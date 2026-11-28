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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginApplySession,
  recoverApplyJournal,
  readApplyLockStatus,
  readApplyLockStatuses,
} from "./apply-session.js";
import { scanToPlan } from "./engine.js";
import { DEFAULT_CONFIG } from "./config.js";

const roots: string[] = [];
const oldConfig = process.env.SWEEP_CONFIG_DIR;
const oldAuthority = process.env.SWEEP_APPLY_AUTHORITY_DIR;
const oldFault = process.env.SWEEP_FAULT_INJECTION;
const oldHost = process.env.SWEEP_APPLY_HOST_ID;
const oldBoot = process.env.SWEEP_APPLY_BOOT_ID;
afterEach(() => {
  if (oldConfig === undefined) delete process.env.SWEEP_CONFIG_DIR;
  else process.env.SWEEP_CONFIG_DIR = oldConfig;
  if (oldAuthority === undefined) delete process.env.SWEEP_APPLY_AUTHORITY_DIR;
  else process.env.SWEEP_APPLY_AUTHORITY_DIR = oldAuthority;
  if (oldFault === undefined) delete process.env.SWEEP_FAULT_INJECTION;
  else process.env.SWEEP_FAULT_INJECTION = oldFault;
  if (oldHost === undefined) delete process.env.SWEEP_APPLY_HOST_ID;
  else process.env.SWEEP_APPLY_HOST_ID = oldHost;
  if (oldBoot === undefined) delete process.env.SWEEP_APPLY_BOOT_ID;
  else process.env.SWEEP_APPLY_BOOT_ID = oldBoot;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sweep-session-"));
  roots.push(root);
  process.env.SWEEP_CONFIG_DIR = join(root, "config");
  process.env.SWEEP_FAULT_INJECTION = "1";
  process.env.SWEEP_APPLY_AUTHORITY_DIR = join(root, "authority");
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
    expect(() => beginApplySession(plan, "rust")).toThrow("overlaps this canonical target");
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
  writeFileSync(
    session.journalPath,
    raw +
      JSON.stringify({ type: "outcome", candidateId: id, status: "deleted" }) +
      '\n{"type":"complete"',
  );
  const recovered = recoverApplyJournal(session.journalPath);
  expect(recovered.complete).toBe(false);
  expect(recovered.candidates[0]!.status).toBe("unknown");
  expect(recovered.candidates[0]!.recordedStatus).toBe("deleted");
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
  process.env.SWEEP_APPLY_HOST_ID = "machine:apply-session-test-host";
  process.env.SWEEP_APPLY_BOOT_ID = "apply-session-test-boot";
  const plan = await fixture();
  expect(readApplyLockStatus().held).toBe(false);
  const session = beginApplySession(plan, "js");
  try {
    const expectedStatus = "running";
    expect(readApplyLockStatus()).toMatchObject({
      held: true,
      processStatus: expectedStatus,
      owner: {
        pid: process.pid,
        targetDir: plan.targetDir,
        journalPath: session.journalPath,
      },
    });
    expect(recoverApplyJournal(session.journalPath).activeSession).toMatchObject({
      pid: process.pid,
      processStatus: expectedStatus,
    });
    expect(
      readdirSync(join(process.env.SWEEP_APPLY_AUTHORITY_DIR!, "sessions")).some((name) =>
        name.endsWith(".lock"),
      ),
    ).toBe(true);
  } finally {
    session.close();
  }
  expect(readApplyLockStatus().held).toBe(false);
});

test("registry lock diagnostics do not require apply-only owner fields", async () => {
  process.env.SWEEP_APPLY_HOST_ID = "machine:apply-session-test-host";
  process.env.SWEEP_APPLY_BOOT_ID = "apply-session-test-boot";
  const plan = await fixture();
  const session = beginApplySession(plan, "js");
  try {
    const authority = process.env.SWEEP_APPLY_AUTHORITY_DIR!;
    const sessionLock = readdirSync(join(authority, "sessions")).find((name) =>
      name.endsWith(".lock"),
    )!;
    const owner = JSON.parse(
      readFileSync(join(authority, "sessions", sessionLock, "owner.json"), "utf8"),
    ) as Record<string, unknown>;
    owner.kind = "registry";
    delete owner.journalPath;
    delete owner.targetDir;
    const registryLock = join(authority, "registry.lock");
    mkdirSync(registryLock);
    writeFileSync(join(registryLock, "owner.json"), JSON.stringify(owner));

    const status = readApplyLockStatuses().find((lock) => lock.kind === "registry");
    expect(status).toMatchObject({
      processStatus: "running",
      owner: { pid: process.pid, sessionId: owner.sessionId },
    });
    expect(status?.detail).toBeUndefined();
    expect(status?.owner?.journalPath).toBeUndefined();
    expect(status?.owner?.targetDir).toBeUndefined();
  } finally {
    session.close();
  }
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
