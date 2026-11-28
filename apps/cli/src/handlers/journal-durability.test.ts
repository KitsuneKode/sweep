/**
 * Crash, race and I/O-fault coverage for apply journals through the real CLI
 * in child processes: a preload injects pauses or EIO at exact journal syncs,
 * the parent kills the child, then `sweep recover --json` reads the result.
 * Linux only: the injector names an fd's file through /proc/self/fd.
 */
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "@kitsunekode/sweep-core/config";
import { scanToPlan } from "@kitsunekode/sweep-core/engine";

const BIN = join(import.meta.dir, "..", "bin.ts");
const CORE_SESSION = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "packages/core/src/apply-session.ts",
);
const linuxOnly = test.skipIf(process.platform !== "linux");

const roots: string[] = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Pauses (or fails) inside fsyncSync once a journal's last record is `type`. */
const INJECTOR = `
import * as fs from "node:fs";
import { spyOn } from "bun:test";
const real = fs.fsyncSync;
const [mode, recordType] = (process.env.SWEEP_TEST_FAULT ?? "").split(":");
spyOn(fs, "fsyncSync").mockImplementation((fd) => {
  let last;
  try {
    const path = fs.readlinkSync("/proc/self/fd/" + fd);
    if (path.endsWith(".jsonl")) last = JSON.parse(fs.readFileSync(path, "utf8").trim().split("\\n").at(-1)).type;
  } catch {}
  if (last !== recordType) return real(fd);
  if (mode === "eio") throw Object.assign(new Error("EIO: injected i/o error, fsync"), { code: "EIO" });
  if (mode === "pause-after") real(fd);
  process.stderr.write("PAUSED\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
});
`;

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sweep-journal-durability-"));
  roots.push(root);
  const config = join(root, "config");
  const project = join(root, "project");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  writeFileSync(join(project, "node_modules", "data"), "x");
  const { plan } = await scanToPlan(project, DEFAULT_CONFIG);
  const planPath = join(root, "plan.json");
  writeFileSync(planPath, JSON.stringify(plan));
  const injector = join(root, "inject.ts");
  writeFileSync(injector, INJECTOR);
  const env = { ...process.env, SWEEP_CONFIG_DIR: config };
  return { root, config, project, planPath, injector, env, plan };
}

function journalsOf(config: string): string[] {
  const dir = join(config, "journals");
  return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
}

async function waitForPause(child: ReturnType<typeof Bun.spawn>): Promise<void> {
  const reader = (child.stderr as ReadableStream<Uint8Array>).getReader();
  let seen = "";
  const deadline = Date.now() + 20_000;
  while (!seen.includes("PAUSED")) {
    if (Date.now() > deadline) throw new Error(`child never paused: ${seen}`);
    const { done, value } = await reader.read();
    if (done) throw new Error(`child exited before pausing: ${seen}`);
    seen += Buffer.from(value).toString("utf8");
  }
  reader.releaseLock();
}

function applyChild(f: Awaited<ReturnType<typeof fixture>>, fault: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      f.injector,
      BIN,
      "apply",
      "--plan",
      f.planPath,
      "--yes",
      "--json",
      "--engine",
      "js",
    ],
    {
      env: { ...f.env, SWEEP_TEST_FAULT: fault },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  children.push(child);
  return child;
}

function cli(args: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawnSync([process.execPath, BIN, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: Buffer.from(proc.stdout).toString("utf8"),
    stderr: Buffer.from(proc.stderr).toString("utf8"),
  };
}

// Codex #1 (kill): a receipt written but not yet synced is provisional.
linuxOnly(
  "SIGKILL between the receipt write and its fsync recovers as provisional, never complete",
  async () => {
    const f = await fixture();
    const child = applyChild(f, "pause-before:receipt");
    await waitForPause(child);
    child.kill("SIGKILL");
    await child.exited;
    const [journal] = journalsOf(f.config);
    expect(readFileSync(journal!, "utf8")).toContain('"type":"receipt"');
    const recovered = cli(["recover", "--json", "--journal", journal!], f.env);
    expect(recovered.exitCode).toBe(5);
    const report = JSON.parse(recovered.stdout);
    expect(report).toMatchObject({
      complete: false,
      receipt: "provisional",
      health: "incomplete",
      activeSession: { processStatus: "not_found" },
    });
    expect(report.candidates[0]).toMatchObject({ status: "unknown", recordedStatus: "removed" });
    // The dead owner's lock is never guessed safe.
    const again = cli(["apply", "--plan", f.planPath, "--yes", "--json", "--engine", "js"], f.env);
    expect(again.exitCode).toBe(2);
    expect(again.stderr).toContain("apply_busy");
  },
  30_000,
);

// Codex #1 (EIO): commit failure reaches the CLI result and exit code.
linuxOnly(
  "EIO at the receipt fsync fails the apply with an unknown outcome and keeps the lock",
  async () => {
    const f = await fixture();
    const child = applyChild(f, "eio:receipt");
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
    ]);
    expect(exitCode).toBe(4);
    expect(stdout).toBe("");
    const error = JSON.parse(stderr.trim().split("\n").at(-1)!);
    expect(error).toMatchObject({ code: "apply_outcome_unknown", applyOutcome: "unknown" });
    expect(error.message).toContain("could not be committed");
    expect(existsSync(join(f.config, "apply.lock"))).toBe(true);
    const [journal] = journalsOf(f.config);
    const recovered = cli(["recover", "--json", "--journal", journal!], f.env);
    expect(recovered.exitCode).toBe(5);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      complete: false,
      receipt: "provisional",
    });
  },
  30_000,
);

function committedJournal(path: string, targetDir: string, sessionId: string, mtime: Date) {
  const records = [
    { type: "journal", schema: 2, sessionId, createdAt: mtime.toISOString() },
    { type: "intent", schema: 2, sessionId, targetDir, engine: "js" },
    { type: "candidate", sessionId, candidateId: "c", path: join(targetDir, "node_modules") },
    { type: "armed", sessionId, selectedCount: 1 },
    { type: "outcome", sessionId, candidateId: "c", status: "removed" },
    {
      type: "receipt",
      schema: 2,
      sessionId,
      receiptId: `r-${sessionId}`,
      selectedCount: 1,
      outcomeCount: 1,
      stopped: false,
    },
    { type: "commit", sessionId, receiptId: `r-${sessionId}` },
  ];
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, {
    mode: 0o600,
  });
  utimesSync(path, mtime, mtime);
}

// Codex #2: retention cannot unlink a journal a live (or dead) lock references.
linuxOnly(
  "a concurrent pruner cannot remove the committed journal a paused lock holder references",
  async () => {
    const f = await fixture();
    const journals = join(f.config, "journals");
    mkdirSync(journals, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (let index = 0; index < 16; index++)
      committedJournal(
        join(journals, `${index}.jsonl`),
        f.project,
        `s-${index}`,
        new Date(now - index * 1000),
      );
    const writer = applyChild(f, "pause-after:commit");
    await waitForPause(writer);
    const own = journalsOf(f.config).filter((path) => !/\/\d+\.jsonl$/.test(path));
    expect(own).toHaveLength(1);
    // Oldest of 17 healthy-looking journals: first in line for count pressure.
    const old = new Date(now - 3_600_000);
    utimesSync(own[0]!, old, old);

    const pruner = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { pruneApplyJournals } from ${JSON.stringify(CORE_SESSION)};
         try { pruneApplyJournals(); console.log("pruned"); }
         catch (error) { console.log(error.refusalCode ?? error.message); }`,
      ],
      { env: f.env, stdout: "pipe", stderr: "pipe" },
    );
    expect(Buffer.from(pruner.stdout).toString("utf8").trim()).toBe("apply_busy");
    const competing = cli(
      ["apply", "--plan", f.planPath, "--yes", "--json", "--engine", "js"],
      f.env,
    );
    expect(competing.exitCode).toBe(2);
    expect(existsSync(own[0]!)).toBe(true);

    // A holder that dies after its commit still never reads as complete.
    writer.kill("SIGKILL");
    await writer.exited;
    const recovered = cli(["recover", "--json", "--journal", own[0]!], f.env);
    expect(recovered.exitCode).toBe(5);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      complete: false,
      receipt: "committed",
      activeSession: { processStatus: "not_found" },
    });
    expect(existsSync(own[0]!)).toBe(true);
  },
  30_000,
);

// Final review blocker 1: after EIO at the commit fsync, no spelling of the
// same journal inode may certify it while the lock still names the session.
linuxOnly(
  "EIO at the commit fsync stays uncertified through an alias of the config directory",
  async () => {
    const f = await fixture();
    const child = applyChild(f, "eio:commit");
    const [exitCode, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr as ReadableStream).text(),
    ]);
    expect(exitCode).toBe(4);
    expect(JSON.parse(stderr.trim().split("\n").at(-1)!)).toMatchObject({
      applyOutcome: "unknown",
    });
    const [journal] = journalsOf(f.config);
    const alias = join(f.root, "alias");
    symlinkSync(f.config, alias);
    for (const path of [journal!, join(alias, "journals", journal!.split("/").at(-1)!)]) {
      const recovered = cli(["recover", "--json", "--journal", path], f.env);
      expect(recovered.exitCode).toBe(5);
      const report = JSON.parse(recovered.stdout);
      expect(report).toMatchObject({ complete: false, receipt: "committed" });
      expect(report.candidates[0].status).toBe("unknown");
    }
  },
  30_000,
);

// CodeRabbit r4728121660: the header schema never reaches output unvalidated.
test("recover never prints a raw header schema value", async () => {
  const f = await fixture();
  const journals = join(f.config, "journals");
  mkdirSync(journals, { recursive: true, mode: 0o700 });
  const path = join(journals, "hostile.jsonl");
  writeFileSync(
    path,
    `${JSON.stringify({ type: "journal", schema: "\u001b]0;pwned\u0007\u009b31m", sessionId: "h" })}\n`,
    { mode: 0o600 },
  );
  const human = cli(["recover", "--journal", path], f.env);
  expect(human.exitCode).toBe(5);
  expect(human.stdout).toContain("Schema: unavailable");
  expect(human.stdout).not.toContain("pwned");
  const json = cli(["recover", "--json", "--journal", path], f.env);
  expect(json.stdout).not.toContain("pwned");
  expect(JSON.parse(json.stdout).schemaVersion).toBeUndefined();
});
