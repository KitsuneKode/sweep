/**
 * Process hygiene for fake-engine fixtures.
 *
 * Some fixtures must outlive a single request (a "stuck" engine that never
 * answers cancel). The code under test spawns them, so the test never holds
 * their handle, and a cooperative-apply child runs in its own process group,
 * so a killed or interrupted test runner cannot take it down. Before this
 * helper existed, such fixtures stayed alive for hours after the run ended.
 *
 * - `fixtureLifeline(registry)` is a JS prelude for `#!` bun/node fixtures.
 *   It records the fixture's pid and script path in `registry`, exits when
 *   the parent that spawned it goes away, and exits after a hard deadline,
 *   so even a crashed test run cannot leak it for long.
 * - `reapFixtureProcesses(registry)` runs in `afterEach`. It gives recorded
 *   fixtures a short grace to exit, SIGKILLs the process group (or Windows
 *   process tree) of any that are still alive, waits until they are gone,
 *   and returns the ones that were still alive after the grace.
 * - `assertNoLeakedFixtures(leaked)` turns that list into a test failure.
 *   Call it after cleanup so a leak fails the suite without skipping the
 *   rest of teardown.
 */

import { spawnSync, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** Longer than any in-repo watchdog (the cooperative-cancel one is 30 s). */
export const FIXTURE_MAX_LIFETIME_MS = 60_000;
/** How long a fixture may take to exit by itself after its test ends. */
export const FIXTURE_EXIT_GRACE_MS = 2_000;
const KILL_WAIT_MS = 5_000;
const POLL_MS = 20;

/** Exit codes a fixture uses when a lifeline (not its test) ends it. */
export const FIXTURE_ORPHANED_EXIT = 70;
export const FIXTURE_DEADLINE_EXIT = 71;

export interface FixtureRecord {
  pid: number;
  /** `process.argv[1]` of the fixture; checked before signalling to rule out pid reuse. */
  script: string;
}

/**
 * JS statements to put right after a fixture's `#!` line. Uses `require`
 * inside a block so it can sit before or after the fixture's own `import`s.
 */
export function fixtureLifeline(
  registryDir: string,
  maxLifetimeMs: number = FIXTURE_MAX_LIFETIME_MS,
): string {
  return `{
  const fs = require("node:fs");
  const path = require("node:path");
  const registry = ${JSON.stringify(registryDir)};
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(
    path.join(registry, String(process.pid)),
    JSON.stringify({ pid: process.pid, script: process.argv[1] ?? "" }),
  );
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) process.exit(${FIXTURE_ORPHANED_EXIT});
  }, 250).unref();
  setTimeout(() => process.exit(${FIXTURE_DEADLINE_EXIT}), ${maxLifetimeMs}).unref();
}
`;
}

function readRecords(registryDir: string): FixtureRecord[] {
  let names: string[];
  try {
    names = readdirSync(registryDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const records: FixtureRecord[] = [];
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(registryDir, name), "utf8")) as FixtureRecord;
      if (Number.isSafeInteger(parsed.pid) && parsed.pid > 0 && typeof parsed.script === "string")
        records.push(parsed);
    } catch {
      // A partial record means the fixture died mid-write. Without its script
      // path the pid cannot be told apart from a reused one, so leave it.
    }
  }
  return records;
}

/**
 * True while the recorded fixture is running. A zombie counts as gone: its
 * parent (often the test runner itself) reaps it on the next event-loop turn.
 * A pid whose command line no longer names the fixture script was reused.
 */
export function isFixtureAlive(record: FixtureRecord): boolean {
  if (process.platform === "win32") {
    try {
      process.kill(record.pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform === "linux") {
    let stat: string;
    let cmdline: string;
    try {
      stat = readFileSync(`/proc/${record.pid}/stat`, "utf8");
      cmdline = readFileSync(`/proc/${record.pid}/cmdline`, "utf8");
    } catch {
      return false;
    }
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    if (state === "Z" || state === "X") return false;
    return cmdline.split("\0").includes(record.script);
  }
  const ps = spawnSync("ps", ["-o", "stat=", "-o", "command=", "-p", String(record.pid)], {
    encoding: "utf8",
  });
  const line = ps.stdout?.trim() ?? "";
  if (ps.status !== 0 || line === "") return false;
  if (line.startsWith("Z")) return false;
  return line.includes(record.script);
}

/** SIGKILL the fixture's process group and the fixture itself (tree on Windows). */
export function killFixtureTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGKILL");
    } catch {
      // Not a group leader, or already gone.
    }
  }
}

async function waitUntilGone(records: FixtureRecord[], ms: number): Promise<FixtureRecord[]> {
  const deadline = Date.now() + ms;
  let live = records.filter(isFixtureAlive);
  while (live.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    live = live.filter(isFixtureAlive);
  }
  return live;
}

/**
 * Kill and wait out every fixture recorded in `registryDir`, then remove
 * the registry. Returns the fixtures still running after `graceMs` - each
 * one is a leak the test should fail on. Throws only if a fixture survives
 * SIGKILL, which means it cannot be cleaned up at all.
 */
export async function reapFixtureProcesses(
  registryDir: string,
  { graceMs = FIXTURE_EXIT_GRACE_MS }: { graceMs?: number } = {},
): Promise<FixtureRecord[]> {
  const records = readRecords(registryDir);
  const leaked = await waitUntilGone(records, graceMs);
  for (const record of leaked) killFixtureTree(record.pid);
  const survivors = await waitUntilGone(leaked, KILL_WAIT_MS);
  rmSync(registryDir, { recursive: true, force: true });
  if (survivors.length > 0) {
    throw new Error(
      `fixture processes survived SIGKILL: ${survivors.map((r) => `${r.pid} (${r.script})`).join(", ")}`,
    );
  }
  return leaked;
}

/** Fail the current test when `reapFixtureProcesses` found a leak. */
export function assertNoLeakedFixtures(leaked: readonly FixtureRecord[]): void {
  if (leaked.length === 0) return;
  throw new Error(
    `test left fixture processes running (killed now): ${leaked
      .map((r) => `${r.pid} ${r.script}`)
      .join(", ")}`,
  );
}

/**
 * For processes a test spawns itself: kill the group/tree and wait for the
 * child to be reaped, so nothing outlives the test even when it fails.
 */
export async function killAndReap(child: ChildProcess, ms: number = KILL_WAIT_MS): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  killFixtureTree(child.pid);
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, ms))]);
}
