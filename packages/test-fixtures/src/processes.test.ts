import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoLeakedFixtures,
  FIXTURE_DEADLINE_EXIT,
  fixtureLifeline,
  isFixtureAlive,
  killAndReap,
  reapFixtureProcesses,
  type FixtureRecord,
} from "./processes.js";

const posix = process.platform !== "win32";
let root: string;
let registry: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-fixture-processes-test-"));
  registry = join(root, "registry");
});

afterEach(async () => {
  // The suite under test is also the safety net for its own fixtures.
  await reapFixtureProcesses(registry, { graceMs: 0 });
  rmSync(root, { recursive: true, force: true });
});

function writeFixture(name: string, body: string, maxLifetimeMs?: number): string {
  const path = join(root, name);
  writeFileSync(path, `#!${process.execPath}\n${fixtureLifeline(registry, maxLifetimeMs)}${body}`);
  chmodSync(path, 0o700);
  return path;
}

async function waitFor(predicate: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function records(): FixtureRecord[] {
  return existsSync(registry)
    ? readdirSync(registry).map((name) => ({ pid: Number(name), script: "" }))
    : [];
}

describe.skipIf(!posix)("fixture process guard", () => {
  test("a fixture still running after its test is reported, killed and reaped", async () => {
    const script = writeFixture("stuck", "setInterval(() => {}, 1000);\n");
    // Detached like a cooperative-apply engine: its own process group.
    const child = spawn(script, [], { detached: true, stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("close", resolve));
    await waitFor(() => records().length === 1);
    const pid = child.pid!;

    const leaked = await reapFixtureProcesses(registry, { graceMs: 50 });
    expect(leaked).toEqual([{ pid, script }]);
    expect(() => assertNoLeakedFixtures(leaked)).toThrow(/left fixture processes running/);
    await exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(isFixtureAlive({ pid, script })).toBe(false);
    expect(existsSync(registry)).toBe(false);
  });

  test("a fixture that exits within the grace is not a leak", async () => {
    const script = writeFixture("quick", "setTimeout(() => process.exit(0), 100);\n");
    const child = spawn(script, [], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("close", resolve));
    await waitFor(() => records().length === 1);
    expect(await reapFixtureProcesses(registry, { graceMs: 3_000 })).toEqual([]);
    await exited;
    expect(child.exitCode).toBe(0);
  });

  test("an orphaned fixture exits by itself when its parent dies", async () => {
    // A parent that spawns the fixture into its own group and then dies, as
    // a killed test runner would. Nothing else ever signals the fixture.
    const script = writeFixture("orphan", "setInterval(() => {}, 1000);\n");
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const c = require("node:child_process").spawn(${JSON.stringify(script)}, [], { detached: true, stdio: "ignore" }); c.unref(); setTimeout(() => process.exit(0), 300);`,
      ],
      { stdio: "ignore" },
    );
    await new Promise((resolve) => parent.once("close", resolve));
    await waitFor(() => records().length === 1);
    const [{ pid }] = records() as [FixtureRecord];
    await waitFor(() => !isFixtureAlive({ pid, script }), 3_000);
    expect(await reapFixtureProcesses(registry, { graceMs: 0 })).toEqual([]);
  });

  test("a fixture exits at its hard deadline", async () => {
    const script = writeFixture("deadline", "setInterval(() => {}, 1000);\n", 200);
    const child = spawn(script, [], { stdio: "ignore" });
    await new Promise((resolve) => child.once("close", resolve));
    expect(child.exitCode).toBe(FIXTURE_DEADLINE_EXIT);
  });

  test("a recorded pid now running something else is never signalled", async () => {
    // Pid reuse: the record names a script this process is not running.
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      const stale = { pid: bystander.pid!, script: join(root, "gone-fixture") };
      expect(isFixtureAlive(stale)).toBe(false);
      mkdirSync(registry, { recursive: true });
      writeFileSync(join(registry, String(stale.pid)), JSON.stringify(stale));
      expect(await reapFixtureProcesses(registry, { graceMs: 0 })).toEqual([]);
      expect(bystander.exitCode).toBeNull();
      expect(bystander.signalCode).toBeNull();
    } finally {
      await killAndReap(bystander);
    }
    expect(bystander.signalCode).toBe("SIGKILL");
  });

  test("killAndReap takes down a detached child's whole group", async () => {
    const grandchildPidFile = join(root, "grandchild.pid");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const g = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(grandchildPidFile)}, String(g.pid)); setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: "ignore" },
    );
    await waitFor(() => existsSync(grandchildPidFile));
    const grandchild = Number(readFileSync(grandchildPidFile, "utf8"));
    await killAndReap(child);
    expect(child.signalCode).toBe("SIGKILL");
    await waitFor(() => {
      try {
        process.kill(grandchild, 0);
        // Still listed: alive or a zombie awaiting its reaper.
        const stat = existsSync(`/proc/${grandchild}/stat`)
          ? readFileSync(`/proc/${grandchild}/stat`, "utf8")
          : "";
        return stat.includes(") Z");
      } catch {
        return true;
      }
    });
  });
});
