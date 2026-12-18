/**
 * Cross-process widget cache updates (#203). Every `sweep widget` refresh
 * re-reads the cache envelope, adds its root and renames a new file into
 * place. Without serialization two processes can read the same envelope and
 * the second rename drops the first one's root.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SELECTION_POLICY,
  PROTOCOL_VERSION,
  type ScanPlan,
} from "@kitsunekode/sweep-protocol";
import {
  buildWidgetSnapshot,
  readWidgetCacheEnvelope,
  WIDGET_CACHE_LOCK_STALE_MS,
  widgetCacheLockPath,
  writeWidgetCacheEntry,
} from "./widget.js";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sweep-widget-lock-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function planFor(targetDir: string, createdAtMs: number): ScanPlan {
  const path = `${targetDir}/app/node_modules`;
  return {
    protocolVersion: PROTOCOL_VERSION,
    targetDir,
    selectionPolicy: DEFAULT_SELECTION_POLICY,
    candidates: [
      {
        id: "c_1",
        path,
        name: "node_modules",
        kind: "node_modules",
        estimatedBytes: 4096,
        bytesKnown: true,
        isSymlink: false,
        entryType: "directory",
        riskTier: "safe",
        reasons: ["default-pattern"],
        selectedByDefault: true,
        projectRoot: `${targetDir}/app`,
      },
    ],
    summary: {
      candidateCount: 1,
      estimatedTotalBytes: 4096,
      scannedDirs: 3,
      skippedDirs: 0,
      exact: false,
      selectedCount: 1,
      riskCounts: { safe: 1, caution: 0, dangerous: 0, blocked: 0 },
    },
    selectedCandidateIds: ["c_1"],
    createdAt: new Date(createdAtMs).toISOString(),
  };
}

function snapshotFor(targetDir: string, atMs = Date.now()) {
  return buildWidgetSnapshot(planFor(targetDir, atMs), { nowMs: atMs, disk: null });
}

/** A writer process: waits for a shared start time, then hammers the cache. */
function writerSource(cachePath: string, roots: string[], rounds: number, startAt: number): string {
  const widget = JSON.stringify(join(import.meta.dir, "widget.ts"));
  const plans = JSON.stringify(Object.fromEntries(roots.map((root) => [root, planFor(root, 0)])));
  return `
import { buildWidgetSnapshot, writeWidgetCacheEntry } from ${widget};
const plans = ${plans};
while (Date.now() < ${startAt}) {}
let failed = 0;
for (let round = 0; round < ${rounds}; round++) {
  for (const root of Object.keys(plans)) {
    const at = Date.now();
    const plan = { ...plans[root], createdAt: new Date(at).toISOString() };
    const snapshot = buildWidgetSnapshot(plan, { nowMs: at, disk: null });
    if (!writeWidgetCacheEntry(snapshot, { cachePath: ${JSON.stringify(cachePath)}, lockWaitMs: 5000 })) failed++;
  }
}
process.stdout.write(JSON.stringify({ failed }));
`;
}

async function runWriter(
  script: string,
): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (out += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => (err += c));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 60_000);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { code, out, err };
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe("widget cache cross-process updates", () => {
  test("two processes writing different roots at once both keep every root", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "cache", "widget-v1.json");
    const startAt = Date.now() + 750;
    const writers = [
      ["/work/a/one", "/work/a/two", "/work/a/three"],
      ["/work/b/one", "/work/b/two", "/work/b/three"],
    ].map((roots, i) => {
      const script = join(dir, `writer-${i}.ts`);
      writeFileSync(script, writerSource(cachePath, roots, 40, startAt));
      return runWriter(script);
    });
    const results = await Promise.all(writers);
    for (const result of results) {
      expect(result).toMatchObject({ code: 0, err: "" });
      expect(JSON.parse(result.out)).toEqual({ failed: 0 });
    }
    const roots = Object.keys(readWidgetCacheEnvelope(cachePath).entries).sort();
    expect(roots).toEqual([
      "/work/a/one",
      "/work/a/three",
      "/work/a/two",
      "/work/b/one",
      "/work/b/three",
      "/work/b/two",
    ]);
    expect(existsSync(widgetCacheLockPath(cachePath))).toBe(false);
  }, 90_000);

  test("a held lock bounds the wait, skips the write and leaves the cache alone", () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "widget-v1.json");
    expect(writeWidgetCacheEntry(snapshotFor("/work/kept"), { cachePath })).toBe(true);
    const before = readFileSync(cachePath, "utf8");

    const lockPath = widgetCacheLockPath(cachePath);
    writeFileSync(lockPath, JSON.stringify({ pid: 1, token: "someone-else" }), { mode: 0o600 });
    const started = performance.now();
    expect(writeWidgetCacheEntry(snapshotFor("/work/lost"), { cachePath, lockWaitMs: 120 })).toBe(
      false,
    );
    const waited = performance.now() - started;
    expect(waited).toBeGreaterThanOrEqual(100);
    expect(waited).toBeLessThan(1_000);
    expect(readFileSync(cachePath, "utf8")).toBe(before);
    // Not ours: the other holder's lock is never removed.
    expect(readFileSync(lockPath, "utf8")).toContain("someone-else");
  });

  test("a zero wait never blocks", () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "widget-v1.json");
    writeFileSync(widgetCacheLockPath(cachePath), "{}", { mode: 0o600 });
    const started = performance.now();
    expect(writeWidgetCacheEntry(snapshotFor("/work/x"), { cachePath, lockWaitMs: 0 })).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
    expect(existsSync(cachePath)).toBe(false);
  });

  test("a lock left by a crashed writer is broken once stale", () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "widget-v1.json");
    const lockPath = widgetCacheLockPath(cachePath);
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "crashed" }), { mode: 0o600 });
    const old = (Date.now() - WIDGET_CACHE_LOCK_STALE_MS - 1_000) / 1000;
    utimesSync(lockPath, old, old);
    expect(writeWidgetCacheEntry(snapshotFor("/work/after-crash"), { cachePath })).toBe(true);
    expect(Object.keys(readWidgetCacheEnvelope(cachePath).entries)).toEqual(["/work/after-crash"]);
    expect(existsSync(lockPath)).toBe(false);
  });

  test("a newer entry for the same root written by another process is not replaced by an older one", () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "widget-v1.json");
    const now = Date.now();
    expect(writeWidgetCacheEntry(snapshotFor("/work/same", now), { cachePath })).toBe(true);
    expect(writeWidgetCacheEntry(snapshotFor("/work/same", now - 60_000), { cachePath })).toBe(
      true,
    );
    const entry = readWidgetCacheEnvelope(cachePath).entries["/work/same"]!;
    expect(Date.parse(entry.generatedAt)).toBe(now);
  });
});
