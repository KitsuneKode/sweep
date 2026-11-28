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
    lines.push({
      type: "receipt",
      schema: 2,
      sessionId: options.sessionId,
      receiptId: `receipt-${options.sessionId}`,
      selectedCount: 1,
      outcomeCount: 1,
      stopped: false,
      createdAt: new Date().toISOString(),
    });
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
