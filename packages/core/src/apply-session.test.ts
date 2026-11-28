import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { join } from "node:path";
import {
  APPLY_JOURNAL_RETENTION,
  beginApplySession,
  inspectApplyJournals,
  pruneApplyJournals,
  recoverApplyJournal,
  readApplyLockStatus,
} from "./apply-session.js";
import { scanToPlan } from "./engine.js";
import { DEFAULT_CONFIG } from "./config.js";

const roots: string[] = [];
const oldConfig = process.env.SWEEP_CONFIG_DIR;
afterEach(() => {
  if (oldConfig === undefined) delete process.env.SWEEP_CONFIG_DIR;
  else process.env.SWEEP_CONFIG_DIR = oldConfig;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sweep-session-"));
  roots.push(root);
  process.env.SWEEP_CONFIG_DIR = join(root, "config");
  mkdirSync(join(root, "project", "node_modules"), { recursive: true });
  writeFileSync(join(root, "project", "node_modules", "keep"), "data");
  return (await scanToPlan(join(root, "project"), DEFAULT_CONFIG)).plan;
}

test("an unfinished durable intent recovers as unknown and never retries deletion", async () => {
  const plan = await fixture();
  const session = beginApplySession(plan, "js");
  try {
    const recovered = recoverApplyJournal(session.journalPath);
    expect(recovered.complete).toBe(false);
    expect(recovered.candidates.map((c) => c.status)).toEqual(["unknown"]);
    expect(readFileSync(join(plan.candidates[0]!.path, "keep"), "utf8")).toBe("data");
    expect(() => beginApplySession(plan, "rust")).toThrow("apply lock");
  } finally {
    session.close();
  }
});

test("committed outcomes recover and a closed session releases only its own lock", async () => {
  const plan = await fixture();
  const session = beginApplySession(plan, "js");
  session.finish({
    protocolVersion: "1",
    targetDir: plan.targetDir,
    selectedCandidateIds: plan.selectedCandidateIds,
    deletedCount: 0,
    failedCount: 0,
    totalBytesFreed: 0,
    failedPaths: [],
    interrupted: true,
    outcomes: plan.selectedCandidateIds.map((candidateId) => ({
      candidateId,
      status: "unattempted",
    })),
  });
  session.close();
  session.close();
  const recovered = recoverApplyJournal(session.journalPath);
  expect(recovered.complete).toBe(true);
  expect(recovered.candidates[0]!.status).toBe("unattempted");
  const next = beginApplySession(plan, "rust");
  next.close();
});

test("journal storage refuses symlink roots without changing their destination", async () => {
  if (process.platform === "win32") return;
  const plan = await fixture();
  const config = process.env.SWEEP_CONFIG_DIR!;
  const outside = join(roots[0]!, "outside");
  mkdirSync(outside);
  symlinkSync(outside, config);
  expect(() => beginApplySession(plan, "js")).toThrow();
  expect(() => readFileSync(join(outside, "apply.lock", "owner.json"))).toThrow();
});

test("a torn completion cannot turn uncertain intents into deleted receipts", async () => {
  const plan = await fixture();
  const session = beginApplySession(plan, "js");
  session.close();
  const id = plan.selectedCandidateIds[0]!;
  const raw = readFileSync(session.journalPath, "utf8");
  const sessionId = (JSON.parse(raw.split("\n")[0]!) as { sessionId: string }).sessionId;
  writeFileSync(
    session.journalPath,
    raw +
      JSON.stringify({ type: "outcome", sessionId, candidateId: id, status: "removed" }) +
      '\n{"type":"receipt"',
  );
  const recovered = recoverApplyJournal(session.journalPath);
  expect(recovered.complete).toBe(false);
  expect(recovered.health).toBe("torn");
  expect(recovered.candidates[0]!.status).toBe("unknown");
  expect(recovered.candidates[0]!.recordedStatus).toBe("removed");
  expect(existsSync(plan.candidates[0]!.path)).toBe(true);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "failed journal creation releases its empty owned lock before any deletion",
  async () => {
    const plan = await fixture();
    const config = process.env.SWEEP_CONFIG_DIR!;
    const journals = join(config, "journals");
    mkdirSync(journals, { recursive: true, mode: 0o700 });
    chmodSync(journals, 0o500);
    try {
      expect(() => beginApplySession(plan, "js")).toThrow();
      expect(existsSync(join(config, "apply.lock"))).toBe(false);
      expect(readFileSync(join(plan.candidates[0]!.path, "keep"), "utf8")).toBe("data");
    } finally {
      chmodSync(journals, 0o700);
    }
  },
);

test("lock diagnostics report the live owner without releasing or replaying it", async () => {
  const plan = await fixture();
  expect(readApplyLockStatus().held).toBe(false);
  const session = beginApplySession(plan, "js");
  try {
    expect(readApplyLockStatus()).toMatchObject({
      held: true,
      processStatus: "running",
      owner: {
        pid: process.pid,
        targetDir: plan.targetDir,
        journalPath: session.journalPath,
      },
    });
    expect(recoverApplyJournal(session.journalPath).activeSession).toMatchObject({
      pid: process.pid,
      processStatus: "running",
    });
    expect(existsSync(join(process.env.SWEEP_CONFIG_DIR!, "apply.lock"))).toBe(true);
  } finally {
    session.close();
  }
  expect(readApplyLockStatus().held).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "allows an existing 0775 config dir owned by user primary group, refuses other-group and world-writable",
  async () => {
    const plan = await fixture();
    const configDir = process.env.SWEEP_CONFIG_DIR!;
    mkdirSync(configDir, { recursive: true });
    chmodSync(configDir, 0o775);

    const session = beginApplySession(plan, "js");
    session.close();

    const gidSpy = spyOn(process, "getgid").mockReturnValue(process.getgid!() + 1);
    try {
      expect(() => beginApplySession(plan, "js")).toThrow(/chmod 700/);
    } finally {
      gidSpy.mockRestore();
    }

    chmodSync(configDir, 0o777);
    expect(() => beginApplySession(plan, "js")).toThrow(/chmod 700/);
    chmodSync(configDir, 0o700);
  },
);

function writeV2Journal(
  path: string,
  targetDir: string,
  options: { sessionId: string; complete?: boolean; status?: string; candidateId?: string },
): void {
  const candidateId = options.candidateId ?? "candidate-1";
  const lines: Array<Record<string, unknown>> = [
    {
      type: "journal",
      schema: 2,
      sessionId: options.sessionId,
      createdAt: new Date().toISOString(),
    },
    {
      type: "intent",
      schema: 2,
      sessionId: options.sessionId,
      targetDir,
      engine: "js",
      createdAt: new Date().toISOString(),
    },
    {
      type: "candidate",
      sessionId: options.sessionId,
      candidateId,
      path: join(targetDir, "node_modules"),
    },
    { type: "armed", sessionId: options.sessionId, selectedCount: 1 },
    {
      type: "outcome",
      sessionId: options.sessionId,
      candidateId,
      status: options.status ?? "removed",
    },
  ];
  if (options.complete !== false)
    lines.push(
      {
        type: "receipt",
        schema: 2,
        sessionId: options.sessionId,
        receiptId: `receipt-${options.sessionId}`,
        selectedCount: 1,
        outcomeCount: 1,
        stopped: false,
        createdAt: new Date().toISOString(),
      },
      { type: "commit", sessionId: options.sessionId, receiptId: `receipt-${options.sessionId}` },
    );
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { mode: 0o600 });
}

test("schema v2 commits one durable receipt with trash and stopped session state", async () => {
  const plan = await fixture();
  const candidateId = plan.selectedCandidateIds[0]!;
  const candidate = plan.candidates.find((entry) => entry.id === candidateId)!;
  const session = beginApplySession(plan, "js", join(plan.targetDir, ".sweep-trash-test"));
  session.finish({
    protocolVersion: plan.protocolVersion,
    targetDir: plan.targetDir,
    selectedCandidateIds: plan.selectedCandidateIds,
    deletedCount: 1,
    failedCount: 0,
    totalBytesFreed: 1,
    failedPaths: [],
    interrupted: true,
    outcomes: [{ candidateId, status: "deleted" }],
    trashMoves: [
      { path: candidate.path, destination: join(plan.targetDir, ".sweep-trash-test", "0") },
    ],
  });
  session.close();
  const recovered = recoverApplyJournal(session.journalPath);
  expect(recovered).toMatchObject({
    complete: true,
    health: "healthy",
    schemaVersion: 2,
    stopped: true,
  });
  expect(recovered.receiptId).toBeString();
  expect(recovered.candidates[0]!.status).toBe("trash");
  expect(recovered.trashMoves).toHaveLength(1);
  const raw = readFileSync(session.journalPath, "utf8");
  expect((raw.match(/"type":"receipt"/g) ?? []).length).toBe(1);
});

test("legacy v1 journals upgrade read-only while unknown schemas and records fail closed", async () => {
  const plan = await fixture();
  const dir = join(process.env.SWEEP_CONFIG_DIR!, "journals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const targetDir = plan.targetDir;
  const legacy = join(dir, "legacy.jsonl");
  writeFileSync(
    legacy,
    [
      { type: "intent", version: 1, sessionId: "legacy", targetDir, engine: "js" },
      { type: "candidate", candidateId: "c", path: join(targetDir, "node_modules") },
      { type: "armed", selectedCount: 1 },
      { type: "outcome", candidateId: "c", status: "deleted" },
      { type: "complete", selectedCount: 1, interrupted: false },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n") + "\n",
    { mode: 0o600 },
  );
  expect(recoverApplyJournal(legacy)).toMatchObject({
    complete: true,
    health: "healthy",
    schemaVersion: 1,
  });
  expect(recoverApplyJournal(legacy).candidates[0]!.status).toBe("deleted");

  const future = join(dir, "future.jsonl");
  writeFileSync(
    future,
    `${JSON.stringify({ type: "journal", schema: 99, sessionId: "future" })}\n`,
    { mode: 0o600 },
  );
  expect(recoverApplyJournal(future)).toMatchObject({
    complete: false,
    health: "unsupported",
  });

  const invalid = join(dir, "invalid.jsonl");
  writeV2Journal(invalid, targetDir, { sessionId: "invalid", complete: false });
  writeFileSync(
    invalid,
    `${readFileSync(invalid, "utf8")}${JSON.stringify({ type: "unexpected", sessionId: "invalid" })}\n`,
    { mode: 0o600 },
  );
  expect(recoverApplyJournal(invalid)).toMatchObject({ complete: false, health: "invalid" });
});

test("bounded retention prunes old or excess healthy journals but never incomplete evidence", async () => {
  const plan = await fixture();
  const dir = join(process.env.SWEEP_CONFIG_DIR!, "journals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = Date.now();
  for (let index = 0; index < APPLY_JOURNAL_RETENTION.completeFilesKept + 1; index++) {
    const path = join(dir, `healthy-${String(index).padStart(2, "0")}.jsonl`);
    writeV2Journal(path, plan.targetDir, { sessionId: `healthy-${index}` });
    const time = new Date(now - index * 60_000);
    utimesSync(path, time, time);
  }
  const oldPath = join(dir, "healthy-old.jsonl");
  writeV2Journal(oldPath, plan.targetDir, { sessionId: "healthy-old" });
  const oldTime = new Date(now - APPLY_JOURNAL_RETENTION.completeMaxAgeMs - 60_000);
  utimesSync(oldPath, oldTime, oldTime);
  const incompletePath = join(dir, "incomplete.jsonl");
  writeV2Journal(incompletePath, plan.targetDir, { sessionId: "incomplete", complete: false });

  expect(inspectApplyJournals()).toMatchObject({
    entries: expect.any(Array),
    healthy: 18,
    incomplete: 1,
  });
  const pruned = pruneApplyJournals(now);
  expect(pruned.errors).toEqual([]);
  expect(pruned.removed).toContain(oldPath);
  expect(existsSync(incompletePath)).toBe(true);
  const inventory = inspectApplyJournals();
  expect(inventory.healthy).toBe(APPLY_JOURNAL_RETENTION.completeFilesKept);
  expect(inventory.incomplete).toBe(1);
  expect(inventory.entries.length).toBe(APPLY_JOURNAL_RETENTION.completeFilesKept + 1);
  expect(readdirSync(dir)).toContain("incomplete.jsonl");
});

test("the journal inventory cap refuses new apply before mutation", async () => {
  const plan = await fixture();
  const dir = join(process.env.SWEEP_CONFIG_DIR!, "journals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let index = 0; index < APPLY_JOURNAL_RETENTION.maxFiles; index++)
    writeV2Journal(join(dir, `incomplete-${index}.jsonl`), plan.targetDir, {
      sessionId: `incomplete-${index}`,
      complete: false,
    });
  expect(() => beginApplySession(plan, "js")).toThrow(/journal inventory/i);
  expect(existsSync(join(plan.candidates[0]!.path, "keep"))).toBe(true);
  expect(readApplyLockStatus().held).toBe(false);
});

test("an fsync failure after outcome writes keeps the uncertain session locked and unknown", async () => {
  const plan = await fixture();
  const candidateId = plan.selectedCandidateIds[0]!;
  const session = beginApplySession(plan, "js");
  const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementation(() => {
    throw new Error("injected fsync failure");
  });
  try {
    expect(() =>
      session.finish({
        protocolVersion: plan.protocolVersion,
        targetDir: plan.targetDir,
        selectedCandidateIds: plan.selectedCandidateIds,
        deletedCount: 1,
        failedCount: 0,
        totalBytesFreed: 1,
        failedPaths: [],
        outcomes: [{ candidateId, status: "deleted" }],
      }),
    ).toThrow("injected fsync failure");
  } finally {
    fsyncSpy.mockRestore();
  }
  session.close();
  expect(readApplyLockStatus().held).toBe(true);
  const recovered = recoverApplyJournal(session.journalPath);
  expect(recovered.complete).toBe(false);
  expect(recovered.health).toBe("incomplete");
  expect(recovered.candidates[0]!.status).toBe("unknown");
  expect(recovered.candidates[0]!.recordedStatus).toBe("removed");
  expect(existsSync(join(plan.candidates[0]!.path, "keep"))).toBe(true);
});

function deletedReport(plan: Awaited<ReturnType<typeof fixture>>) {
  return {
    protocolVersion: plan.protocolVersion,
    targetDir: plan.targetDir,
    selectedCandidateIds: plan.selectedCandidateIds,
    deletedCount: 1,
    failedCount: 0,
    totalBytesFreed: 1,
    failedPaths: [],
    outcomes: plan.selectedCandidateIds.map((candidateId) => ({
      candidateId,
      status: "deleted" as const,
    })),
  };
}

function journalLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((text) => JSON.parse(text) as Record<string, unknown>);
}

function rewriteJournal(
  path: string,
  edit: (records: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
): void {
  const records = edit(journalLines(path));
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, {
    mode: 0o600,
  });
}

// Codex #1: the receipt is provisional until a commit record follows a
// successful sync; EIO at that sync must never read as success.
test("EIO at the receipt sync leaves a provisional receipt, a held lock and unknown outcomes", async () => {
  const plan = await fixture();
  const session = beginApplySession(plan, "js");
  let calls = 0;
  const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementation(() => {
    calls++;
    // 1: outcomes, 2: receipt.
    if (calls === 2) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
  });
  try {
    expect(() => session.finish(deletedReport(plan))).toThrow("EIO");
  } finally {
    fsyncSpy.mockRestore();
  }
  session.close();
  expect(journalLines(session.journalPath).map((record) => record.type)).toContain("receipt");
  expect(readApplyLockStatus().held).toBe(true);
  const recovered = recoverApplyJournal(session.journalPath);
  expect(recovered).toMatchObject({
    complete: false,
    receipt: "provisional",
    health: "incomplete",
  });
  expect(recovered.candidates[0]).toMatchObject({ status: "unknown", recordedStatus: "removed" });
});

test("a committed journal the lock still references is not complete until release", async () => {
  const plan = await fixture();
  const session = beginApplySession(plan, "js");
  session.finish(deletedReport(plan));
  try {
    const live = recoverApplyJournal(session.journalPath);
    expect(live).toMatchObject({ complete: false, receipt: "committed", health: "incomplete" });
    expect(live.activeSession?.processStatus).toBe("running");
    expect(live.candidates[0]!.status).toBe("unknown");
  } finally {
    session.close();
  }
  const released = recoverApplyJournal(session.journalPath);
  expect(released).toMatchObject({ complete: true, receipt: "committed", health: "healthy" });
  expect(released.candidates[0]!.status).toBe("removed");
  expect(journalLines(session.journalPath).at(-1)!.type).toBe("commit");
});

// Codex #3: coverage is preserved instead of certified as removal.
test("covered and failed-inside outcomes keep their coverage instead of becoming removals", async () => {
  const plan = await fixture();
  const [first] = plan.selectedCandidateIds;
  const session = beginApplySession(plan, "js");
  // A single-candidate plan cannot express coverage; reject inconsistent coverage.
  expect(() =>
    session.finish({
      ...deletedReport(plan),
      outcomes: [{ candidateId: first!, status: "covered", coveredBy: first! }],
    }),
  ).toThrow(/coverage/);
  session.close();
  expect(readApplyLockStatus().held).toBe(true);
});

test("a nested selection keeps covered and failed-inside statuses through recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "sweep-session-nested-"));
  roots.push(root);
  process.env.SWEEP_CONFIG_DIR = join(root, "config");
  const parent = join(root, "project", "node_modules");
  mkdirSync(join(parent, ".cache"), { recursive: true });
  writeFileSync(join(parent, "keep"), "data");
  const { plan } = await scanToPlan(join(root, "project"), DEFAULT_CONFIG);
  plan.candidates.push({
    ...plan.candidates[0]!,
    id: "nested",
    path: join(parent, ".cache"),
    name: ".cache",
  });
  plan.selectedCandidateIds = [plan.candidates[0]!.id, "nested"];
  for (const [parentStatus, childStatus] of [
    ["deleted", "covered"],
    ["failed", "failed"],
  ] as const) {
    const session = beginApplySession(plan, "js");
    session.finish({
      ...deletedReport(plan),
      outcomes: [
        { candidateId: plan.candidates[0]!.id, status: parentStatus },
        { candidateId: "nested", status: childStatus, coveredBy: plan.candidates[0]!.id },
      ],
    });
    session.close();
    const recovered = recoverApplyJournal(session.journalPath);
    expect(recovered.complete).toBe(true);
    expect(recovered.candidates[1]).toMatchObject({
      status: childStatus,
      coveredBy: plan.candidates[0]!.id,
    });
  }
});

// Codex #6 and CodeRabbit r4728121676 / r4728121660.
test("damaged admission, missing trash moves and coerced fields never read as clean outcomes", async () => {
  const plan = await fixture();
  const trash = join(plan.targetDir, ".sweep-trash-test");
  const session = beginApplySession(plan, "js", trash);
  const candidate = plan.candidates[0]!;
  session.finish({
    ...deletedReport(plan),
    trashMoves: [{ path: candidate.path, destination: join(trash, "node_modules") }],
  });
  session.close();
  expect(recoverApplyJournal(session.journalPath)).toMatchObject({
    complete: true,
    health: "healthy",
  });
  const original = readFileSync(session.journalPath, "utf8");
  const reset = () => writeFileSync(session.journalPath, original, { mode: 0o600 });

  rewriteJournal(session.journalPath, (records) =>
    records.map((record) => (record.type === "armed" ? { ...record, selectedCount: 9 } : record)),
  );
  let recovered = recoverApplyJournal(session.journalPath);
  expect(recovered).toMatchObject({ complete: false, health: "invalid", armed: false });
  expect(recovered.candidates[0]!.status).toBe("unknown");

  reset();
  rewriteJournal(session.journalPath, (records) =>
    records.filter((record) => record.type !== "trash_move"),
  );
  recovered = recoverApplyJournal(session.journalPath);
  expect(recovered).toMatchObject({ complete: false, health: "invalid" });
  expect(recovered.trashMoves).toEqual([]);
  expect(recovered.candidates[0]!.status).toBe("unknown");

  reset();
  rewriteJournal(session.journalPath, (records) =>
    records.map((record) =>
      record.type === "outcome" ? { ...record, status: ["trash"] } : record,
    ),
  );
  expect(recoverApplyJournal(session.journalPath)).toMatchObject({
    complete: false,
    health: "invalid",
  });

  for (const schema of ["2", [2], 2.5, "\u001b]0;pwned\u0007"]) {
    reset();
    rewriteJournal(session.journalPath, (records) =>
      records.map((record) => (record.type === "journal" ? { ...record, schema } : record)),
    );
    recovered = recoverApplyJournal(session.journalPath);
    expect(recovered).toMatchObject({ complete: false, health: "invalid" });
    expect(recovered.schemaVersion).toBeUndefined();
  }

  reset();
  rewriteJournal(session.journalPath, (records) =>
    records.map((record) =>
      record.type === "receipt" ? { ...record, selectedCount: "1", outcomeCount: [1] } : record,
    ),
  );
  expect(recoverApplyJournal(session.journalPath)).toMatchObject({ complete: false });
});

test("an apply refuses trash outcomes that move records do not account for", async () => {
  const plan = await fixture();
  const session = beginApplySession(plan, "js", join(plan.targetDir, ".sweep-trash-test"));
  expect(() => session.finish(deletedReport(plan))).toThrow(/trash move/);
  session.close();
  expect(readApplyLockStatus().held).toBe(true);
  expect(recoverApplyJournal(session.journalPath).complete).toBe(false);
});

// Codex #7: writable-by-others journals are not evidence and never pruned.
test.skipIf(process.platform === "win32")(
  "an untrusted journal or journal directory is invalid and protected from pruning",
  async () => {
    const plan = await fixture();
    const dir = join(process.env.SWEEP_CONFIG_DIR!, "journals");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = Date.now() - APPLY_JOURNAL_RETENTION.completeMaxAgeMs - 60_000;
    const loose = join(dir, "loose.jsonl");
    writeV2Journal(loose, plan.targetDir, { sessionId: "loose" });
    chmodSync(loose, 0o666);
    utimesSync(loose, new Date(old), new Date(old));
    expect(recoverApplyJournal(loose)).toMatchObject({
      complete: false,
      health: "invalid",
      trustIssue: "world_writable",
    });
    expect(pruneApplyJournals().removed).toEqual([]);
    expect(existsSync(loose)).toBe(true);

    chmodSync(loose, 0o600);
    chmodSync(dir, 0o777);
    try {
      utimesSync(loose, new Date(old), new Date(old));
      expect(recoverApplyJournal(loose)).toMatchObject({
        complete: false,
        trustIssue: "world_writable",
      });
      expect(inspectApplyJournals().healthy).toBe(0);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(pruneApplyJournals(Date.now()).removed).toEqual([loose]);
  },
);

// Codex #2: an unreadable owner protects everything; pruning needs the lock.
test("an empty lock owner protects every journal and blocks retention", async () => {
  const plan = await fixture();
  const config = process.env.SWEEP_CONFIG_DIR!;
  const dir = join(config, "journals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = join(dir, "old.jsonl");
  writeV2Journal(old, plan.targetDir, { sessionId: "old" });
  const oldTime = new Date(Date.now() - APPLY_JOURNAL_RETENTION.completeMaxAgeMs - 60_000);
  utimesSync(old, oldTime, oldTime);
  mkdirSync(join(config, "apply.lock"), { mode: 0o700 });
  writeFileSync(join(config, "apply.lock", "owner.json"), "", { mode: 0o600 });
  expect(inspectApplyJournals().lockOwnerUnknown).toBe(true);
  expect(recoverApplyJournal(old).lockOwnerUnknown).toBe(true);
  expect(() => pruneApplyJournals()).toThrow(/apply lock/);
  expect(() => beginApplySession(plan, "js")).toThrow(/apply lock/);
  expect(existsSync(old)).toBe(true);
});

// Codex #5: admission reserves the whole transaction and inventory work is bounded.
test.skipIf(process.platform === "win32")(
  "admission reserves the full transaction against protected bytes",
  async () => {
    const plan = await fixture();
    const dir = join(process.env.SWEEP_CONFIG_DIR!, "journals");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Sparse: counts toward the cap without using disk.
    const protectedPath = join(dir, "protected.jsonl");
    writeFileSync(protectedPath, "", { mode: 0o600 });
    fs.truncateSync(protectedPath, APPLY_JOURNAL_RETENTION.maxTotalBytes - 1);
    expect(() => beginApplySession(plan, "js")).toThrow(/cannot admit/);
    expect(readApplyLockStatus().held).toBe(false);
    expect(readdirSync(dir)).toEqual(["protected.jsonl"]);
    expect(readFileSync(join(plan.candidates[0]!.path, "keep"), "utf8")).toBe("data");
    // Leave room for less than one session's reservation.
    fs.truncateSync(protectedPath, APPLY_JOURNAL_RETENTION.maxTotalBytes - 512);
    expect(() => beginApplySession(plan, "js")).toThrow(/cannot admit/);
    fs.truncateSync(protectedPath, APPLY_JOURNAL_RETENTION.maxTotalBytes - 64 * 1024);
    beginApplySession(plan, "js").close();
  },
);

test("inventory enumeration and parsing stop at their bounds and keep the rest protected", async () => {
  const plan = await fixture();
  const dir = join(process.env.SWEEP_CONFIG_DIR!, "journals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let index = 0; index <= APPLY_JOURNAL_RETENTION.maxEnumerated; index++)
    writeFileSync(join(dir, `junk-${index}`), "");
  const inventory = inspectApplyJournals();
  expect(inventory.truncated).toBe(true);
  expect(inventory.entries.length).toBe(APPLY_JOURNAL_RETENTION.maxEnumerated);
  expect(() => beginApplySession(plan, "js")).toThrow(/cannot admit/);
  rmSync(dir, { recursive: true });

  if (process.platform === "win32") return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const half = APPLY_JOURNAL_RETENTION.maxParseBytes / 2 + 1;
  for (const name of ["a.jsonl", "b.jsonl"]) {
    writeFileSync(join(dir, name), "", { mode: 0o600 });
    fs.truncateSync(join(dir, name), half);
  }
  const opened: string[] = [];
  const realOpen = fs.openSync;
  const openSpy = spyOn(fs, "openSync").mockImplementation(((
    ...args: Parameters<typeof fs.openSync>
  ) => {
    opened.push(String(args[0]));
    return realOpen(...args);
  }) as typeof fs.openSync);
  let bounded;
  try {
    bounded = inspectApplyJournals();
  } finally {
    openSpy.mockRestore();
  }
  const journalOpens = opened.filter((path) => path.endsWith(".jsonl"));
  expect(journalOpens).toHaveLength(1);
  expect(bounded.entries.map((entry) => entry.health)).toEqual(["unreadable", "unreadable"]);
  expect(bounded.entries.some((entry) => entry.parseError?.includes("parse budget"))).toBe(true);
});

// Codex #4: first-run directories are synced into their parents before admission.
test.skipIf(process.platform === "win32")(
  "a first-run config root is synced into its parent before the journal is armed",
  async () => {
    const plan = await fixture();
    const base = roots[0]!;
    process.env.SWEEP_CONFIG_DIR = join(base, "fresh", "nested", "config");
    const synced: string[] = [];
    const fdPaths = new Map<number, string>();
    const realOpen = fs.openSync;
    const realFsync = fs.fsyncSync;
    const openSpy = spyOn(fs, "openSync").mockImplementation(((
      ...args: Parameters<typeof fs.openSync>
    ) => {
      const fd = realOpen(...args);
      fdPaths.set(fd, String(args[0]));
      return fd;
    }) as typeof fs.openSync);
    const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
      synced.push(fdPaths.get(fd) ?? "?");
      realFsync(fd);
    });
    let session;
    try {
      session = beginApplySession(plan, "js");
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
    session.close();
    const config = process.env.SWEEP_CONFIG_DIR!;
    for (const dir of [base, join(base, "fresh"), join(base, "fresh", "nested"), config])
      expect(synced).toContain(dir);
    // Every new directory entry is durable before the journal's own fsync.
    const journalSync = synced.indexOf(session.journalPath);
    expect(journalSync).toBeGreaterThan(synced.indexOf(base));
    expect(journalSync).toBeGreaterThan(synced.indexOf(config));
  },
);

// Final review blocker 1: the lock reference follows the journal's identity
// and session, not its path spelling; an unreadable owner never certifies.
test.skipIf(process.platform === "win32")(
  "EIO at the commit sync is never certified through an alias of the same journal",
  async () => {
    const plan = await fixture();
    const session = beginApplySession(plan, "js");
    let calls = 0;
    const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementation(() => {
      calls++;
      // 1: outcomes, 2: receipt, 3: commit.
      if (calls === 3) throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
    });
    try {
      expect(() => session.finish(deletedReport(plan))).toThrow("EIO");
    } finally {
      fsyncSpy.mockRestore();
    }
    session.close();
    expect(journalLines(session.journalPath).at(-1)!.type).toBe("commit");
    const config = process.env.SWEEP_CONFIG_DIR!;
    const alias = join(roots[0]!, "alias");
    symlinkSync(config, alias);
    const viaAlias = join(alias, "journals", session.journalPath.split("/").at(-1)!);
    for (const path of [session.journalPath, viaAlias]) {
      const recovered = recoverApplyJournal(path);
      expect(recovered).toMatchObject({ complete: false, receipt: "committed" });
      expect(recovered.activeSession).toBeDefined();
      expect(recovered.candidates[0]!.status).toBe("unknown");
    }
    // The owner's path spelling does not matter either: the session ID does.
    const ownerPath = join(config, "apply.lock", "owner.json");
    const owner = JSON.parse(readFileSync(ownerPath, "utf8"));
    writeFileSync(ownerPath, JSON.stringify({ ...owner, journalPath: join(alias, "elsewhere") }));
    expect(recoverApplyJournal(session.journalPath).complete).toBe(false);
  },
);

test("an unreadable lock owner never yields a complete journal", async () => {
  const plan = await fixture();
  const config = process.env.SWEEP_CONFIG_DIR!;
  const dir = join(config, "journals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "done.jsonl");
  writeV2Journal(path, plan.targetDir, { sessionId: "done" });
  expect(recoverApplyJournal(path).complete).toBe(true);
  mkdirSync(join(config, "apply.lock"), { mode: 0o700 });
  writeFileSync(join(config, "apply.lock", "owner.json"), "{not json", { mode: 0o600 });
  const recovered = recoverApplyJournal(path);
  expect(recovered).toMatchObject({
    complete: false,
    lockOwnerUnknown: true,
    health: "incomplete",
  });
  expect(recovered.candidates[0]).toMatchObject({ status: "unknown", recordedStatus: "removed" });
});

// Linux only: PATH_MAX (4096) admits a journal path long enough to push the
// owner record past the old 4 KiB read bound; macOS caps paths at 1024.
test.skipIf(process.platform !== "linux")(
  "a long-path owner record the writer accepts is one the reader can read",
  async () => {
    const plan = await fixture();
    // Two deep absolute paths push the owner record past the old 4 KiB read bound.
    let config = roots[0]!;
    // The journal path is the config path plus 66 bytes and must stay under
    // PATH_MAX; the owner record adds the target and fixed fields on top.
    while (config.length < 4000)
      config = join(config, "c".repeat(Math.max(1, Math.min(200, 3999 - config.length))));
    process.env.SWEEP_CONFIG_DIR = config;
    const session = beginApplySession(plan, "js");
    try {
      const ownerBytes = readFileSync(join(config, "apply.lock", "owner.json")).length;
      expect(ownerBytes).toBeGreaterThan(4096);
      const lock = readApplyLockStatus();
      expect(lock.owner?.journalPath).toBe(session.journalPath);
      expect(recoverApplyJournal(session.journalPath).activeSession).toBeDefined();
    } finally {
      session.close();
    }
  },
);

// Final review blocker 2: config-ancestry durability is sticky state. A failed
// first attempt leaves the directory behind; a retry must still refuse until
// the sync succeeds.
test.skipIf(process.platform === "win32")(
  "a persistent config-parent sync error refuses every apply until a sync succeeds",
  async () => {
    const plan = await fixture();
    const config = join(roots[0]!, "fresh", "config");
    process.env.SWEEP_CONFIG_DIR = config;
    const parent = join(roots[0]!, "fresh");
    const fdPaths = new Map<number, string>();
    const realOpen = fs.openSync;
    const realFsync = fs.fsyncSync;
    let failParent = true;
    const openSpy = spyOn(fs, "openSync").mockImplementation(((
      ...args: Parameters<typeof fs.openSync>
    ) => {
      const fd = realOpen(...args);
      fdPaths.set(fd, String(args[0]));
      return fd;
    }) as typeof fs.openSync);
    const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
      if (failParent && fdPaths.get(fd) === parent)
        throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
      realFsync(fd);
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(() => beginApplySession(plan, "js")).toThrow("EIO");
        expect(existsSync(config)).toBe(true);
        expect(existsSync(join(config, ".ancestry-durable"))).toBe(false);
        expect(readApplyLockStatus().held).toBe(false);
      }
      expect(readFileSync(join(plan.candidates[0]!.path, "keep"), "utf8")).toBe("data");
      failParent = false;
      beginApplySession(plan, "js").close();
      expect(existsSync(join(config, ".ancestry-durable"))).toBe(true);
      // Established once: a later parent error no longer blocks.
      failParent = true;
      beginApplySession(plan, "js").close();
    } finally {
      openSpy.mockRestore();
      fsyncSpy.mockRestore();
    }
  },
);
