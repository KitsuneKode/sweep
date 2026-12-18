import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  statSync,
  renameSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { applyPlan, applyPlanWithBackend, scanToPlan } from "./engine.js";
import {
  isRustEngineAvailable,
  probeRustEngine,
  resolveRustEngineBinary,
  scanToPlanViaRust,
} from "./rust-engine.js";
import { DEFAULT_SELECTION_POLICY } from "@kitsunekode/sweep-protocol";
import { DEFAULT_CONFIG } from "./config.js";
import { loadPlan } from "./plan.js";
import { readFilesystemIdentity } from "./filesystem-identity.js";
import { beginApplySession, recoverApplyJournal } from "./apply-session.js";
import { cleanupSeededFixtures, seedScenario } from "@kitsunekode/sweep-test-fixtures";
import {
  assertNoLeakedFixtures,
  fixtureLifeline,
  killAndReap,
  reapFixtureProcesses,
} from "@kitsunekode/sweep-test-fixtures/processes";

// Fake engines in this file are `#!` scripts, which need the development opt-in.
const previousScriptEngineOptIn = process.env.SWEEP_ALLOW_SCRIPT_ENGINE;
beforeAll(() => {
  process.env.SWEEP_ALLOW_SCRIPT_ENGINE = "1";
});
afterAll(() => {
  if (previousScriptEngineOptIn === undefined) delete process.env.SWEEP_ALLOW_SCRIPT_ENGINE;
  else process.env.SWEEP_ALLOW_SCRIPT_ENGINE = previousScriptEngineOptIn;
});

const NATIVE_AVAILABLE = isRustEngineAvailable();
if (process.env.SWEEP_REQUIRE_RUST_TESTS === "1" && !NATIVE_AVAILABLE) {
  throw new Error("Native coverage is required, but no usable Rust test engine is available");
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "sweep-engine-test-"));
});

afterEach(async () => {
  // Runs even when the test's assertions failed. Reap before removing the
  // directory the fixtures live in, then fail on any fixture that was still
  // running - the cleanup above has already killed it.
  const leaked = await reapFixtureProcesses(fixtureRegistry());
  rmSync(tmpDir, { recursive: true, force: true });
  cleanupSeededFixtures();
  assertNoLeakedFixtures(leaked);
});

const dir = (...parts: string[]) => join(tmpDir, ...parts);
/** Every `#!` fake engine below records its pid here; see `fixtureLifeline`. */
const fixtureRegistry = () => dir(".fixture-pids");

for (const backend of ["js", "rust"] as const) {
  test.skipIf(backend === "rust" && !NATIVE_AVAILABLE)(
    `${backend}: selected hardlinks do not remove or rewrite unselected copies`,
    async () => {
      const project = dir("project");
      const artifact = join(project, "app-a", "node_modules");
      const other = join(project, "app-b", "node_modules");
      const external = dir("keep");
      mkdirSync(artifact, { recursive: true });
      mkdirSync(other, { recursive: true });
      writeFileSync(external, "shared contents must survive");
      linkSync(external, join(artifact, "shared"));
      linkSync(external, join(other, "shared"));
      const { plan } = await scanToPlan(project, DEFAULT_CONFIG);
      const selected = plan.candidates.find((c) => c.path === artifact)!;
      expect(selected).toBeDefined();
      plan.selectedCandidateIds = [selected.id];
      plan.summary.selectedCount = 1;
      const { report } = await applyPlanWithBackend(plan, backend);
      expect(report.outcomes).toEqual([{ candidateId: selected.id, status: "deleted" }]);
      expect(existsSync(artifact)).toBe(false);
      expect(readFileSync(external, "utf8")).toBe("shared contents must survive");
      expect(readFileSync(join(other, "shared"), "utf8")).toBe("shared contents must survive");
      expect(statSync(external).nlink).toBe(2);
    },
  );
  for (const shape of ["leaf", "interior"] as const) {
    test.skipIf(backend === "rust" && !NATIVE_AVAILABLE)(
      `${backend}: ${shape} directory link removal preserves contents outside the target`,
      async () => {
        const project = dir("project");
        const external = dir("external");
        mkdirSync(project);
        mkdirSync(external);
        writeFileSync(join(external, "keep"), "outside the reviewed root");
        const artifact = join(project, "node_modules");
        if (shape === "interior") {
          mkdirSync(artifact);
          writeFileSync(join(artifact, "owned"), "owned");
        }
        // Junction creation does not need Windows symlink privileges. A
        // creation failure fails qualification rather than skipping coverage.
        symlinkSync(
          external,
          shape === "leaf" ? artifact : join(artifact, "link"),
          process.platform === "win32" ? "junction" : "dir",
        );
        const { plan } = await scanToPlan(project, DEFAULT_CONFIG);
        const candidate = plan.candidates.find((c) => c.path === artifact);
        expect(candidate).toBeDefined();
        plan.selectedCandidateIds = [candidate!.id];
        plan.summary.selectedCount = 1;
        const { report } = await applyPlanWithBackend(plan, backend);
        expect(report.deletedCount).toBe(1);
        expect(report.failedCount).toBe(0);
        expect(report.outcomes).toEqual([{ candidateId: candidate!.id, status: "deleted" }]);
        expect(existsSync(artifact)).toBe(false);
        expect(readFileSync(join(external, "keep"), "utf8")).toBe("outside the reviewed root");
      },
    );
  }
}

test.skipIf(process.platform !== "linux" || !NATIVE_AVAILABLE)(
  "rust: active artifact removal activity reaches the host without changing outcome accounting",
  async () => {
    mkdirSync(dir("node_modules", "nested"), { recursive: true });
    for (let i = 0; i < 1000; i++) writeFileSync(dir("node_modules", "nested", `${i}`), "x");
    writeFileSync(dir("keep"), "keep");
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const counts: number[] = [];
    const result = await applyPlanWithBackend(plan, "rust", {
      onActivity: (entry, n) => {
        expect(entry.path).toBe(dir("node_modules"));
        counts.push(n);
      },
    });
    expect(counts.length).toBeGreaterThan(0);
    expect(counts[0]).toBe(1);
    expect(counts.every((n, i) => i === 0 || n > counts[i - 1]!)).toBe(true);
    expect(result.cleanResult.deleted.length).toBe(1);
    expect(existsSync(dir("node_modules"))).toBe(false);
    expect(readFileSync(dir("keep"), "utf8")).toBe("keep");
  },
);

for (const shape of ["before-begin", "regression", "unsafe-number", "after-deleted"] as const) {
  test.skipIf(process.platform === "win32")(
    `rust: refuses malformed removal activity (${shape})`,
    async () => {
      const { chmodSync } = await import("node:fs");
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const id = plan.selectedCandidateIds[0]!;
      const events = [
        ...(shape === "before-begin" ? [] : [{ type: "apply_begin", candidateId: id }]),
        ...(shape === "after-deleted" ? [{ type: "apply_deleted", candidateId: id }] : []),
        {
          type: "apply_activity",
          candidateId: id,
          removedEntries: shape === "unsafe-number" ? Number.MAX_SAFE_INTEGER + 1 : 2,
        },
        ...(shape === "regression"
          ? [{ type: "apply_activity", candidateId: id, removedEntries: 1 }]
          : []),
      ];
      const binary = dir("activity-engine");
      writeFileSync(
        binary,
        `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}if (process.argv[2] === "--capabilities") {
  process.stdout.write('{"applyControl":true,"planIdentity":true,"applyActivity":true,"execHandshake":true}\\n');
} else {
  process.stdout.write('{"type":"engine_ready"}\\n' + ${JSON.stringify(events.map((event) => JSON.stringify(event)).join("\n") + "\n")});
}
`,
      );
      chmodSync(binary, 0o700);
      const previous = process.env.SWEEP_ENGINE_PATH;
      process.env.SWEEP_ENGINE_PATH = binary;
      try {
        await expect(applyPlanWithBackend(plan, "rust", { onActivity() {} })).rejects.toThrow(
          /removal activity|Outcomes are unknown/,
        );
        expect(existsSync(dir("node_modules"))).toBe(true);
      } finally {
        if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
        else process.env.SWEEP_ENGINE_PATH = previous;
      }
    },
  );
}

for (const backend of ["js", "rust"] as const) {
  test.skipIf(process.platform === "win32")(
    `${backend}: covered alias receipts survive parent removal`,
    async () => {
      mkdirSync(dir("node_modules", "pkg"), { recursive: true });
      symlinkSync(dir("node_modules"), dir("alias"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const parent = plan.candidates.find((c) => c.name === "node_modules")!;
      const child = {
        ...parent,
        path: dir("alias", "pkg"),
        name: "pkg",
        id: "alias-child",
        identity: readFilesystemIdentity(dir("alias", "pkg")),
      };
      plan.candidates.push(child);
      plan.selectedCandidateIds.push(child.id);
      const applied = await applyPlanWithBackend(plan, backend);
      expect(applied.report.deletedCount).toBe(1);
      expect(applied.report.failedCount).toBe(0);
      expect(applied.report.outcomes).toEqual([
        { candidateId: parent.id, status: "deleted" },
        { candidateId: child.id, status: "covered", coveredBy: parent.id },
      ]);
      expect(applied.interrupted).toBe(false);
      expect(existsSync(dir("node_modules"))).toBe(false);
    },
  );
}

async function nestedPlan(childParts: string[]) {
  const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
  const parent = plan.candidates.find((c) => c.name === "node_modules")!;
  const child = {
    ...parent,
    id: "cand_nested",
    path: dir(...childParts),
    identity: readFilesystemIdentity(dir(...childParts)),
    name: childParts.at(-1)!,
  };
  return {
    parent,
    plan: {
      ...plan,
      candidates: [...plan.candidates, child],
      selectedCandidateIds: [parent.id, "cand_nested"],
    },
  };
}

// Codex #3: a nested selection deduped under a recursive removal that failed
// part-way may already be gone. It is failed inside that operation, never
// "unattempted", in both engines.
for (const backend of ["js", "rust"] as const) {
  test.skipIf(
    process.platform === "win32" ||
      process.getuid?.() === 0 ||
      (backend === "rust" && !NATIVE_AVAILABLE),
  )(
    `${backend}: a selection inside a failed recursive removal is failed, never unattempted`,
    async () => {
      mkdirSync(dir("node_modules", "nested", "inner"), { recursive: true });
      mkdirSync(dir("node_modules", "locked"));
      writeFileSync(dir("node_modules", "locked", "pinned"), "x");
      const { plan, parent } = await nestedPlan(["node_modules", "nested"]);
      chmodSync(dir("node_modules", "locked"), 0o500);
      let applied;
      try {
        applied = await applyPlanWithBackend(plan, backend);
      } finally {
        chmodSync(dir("node_modules", "locked"), 0o700);
      }
      expect(applied.report.outcomes).toEqual([
        { candidateId: parent.id, status: "failed" },
        { candidateId: "cand_nested", status: "failed", coveredBy: parent.id },
      ]);
      expect(applied.report.failedCount).toBe(1);
      expect(existsSync(dir("node_modules", "locked", "pinned"))).toBe(true);
    },
  );
}

test("js: a covered child moved out after validation is journaled covered, never removed", async () => {
  mkdirSync(dir("node_modules", "pkg"), { recursive: true });
  writeFileSync(dir("node_modules", "pkg", "survivor"), "data");
  const { plan, parent } = await nestedPlan(["node_modules", "pkg"]);
  const previousConfig = process.env.SWEEP_CONFIG_DIR;
  process.env.SWEEP_CONFIG_DIR = dir("config");
  try {
    const session = beginApplySession(plan, "js");
    let moved = false;
    const applied = await applyPlan(plan, {
      onBegin: () => {
        if (moved) return;
        moved = true;
        renameSync(dir("node_modules", "pkg"), dir("moved-pkg"));
      },
    });
    session.finish(applied.report);
    session.close();
    expect(applied.report.outcomes![1]).toEqual({
      candidateId: "cand_nested",
      status: "covered",
      coveredBy: parent.id,
    });
    const recovered = recoverApplyJournal(session.journalPath);
    expect(recovered.complete).toBe(true);
    expect(recovered.candidates[1]).toMatchObject({ status: "covered", coveredBy: parent.id });
    expect(readFileSync(dir("moved-pkg", "survivor"), "utf8")).toBe("data");
  } finally {
    if (previousConfig === undefined) delete process.env.SWEEP_CONFIG_DIR;
    else process.env.SWEEP_CONFIG_DIR = previousConfig;
  }
});

// Codex #4: a removal is reported only once its parent directory is synced.
test.skipIf(process.platform === "win32")(
  "js: a removal whose parent directory cannot be synced is reported failed",
  async () => {
    mkdirSync(dir("node_modules", "pkg"), { recursive: true });
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const realOpen = fsPromises.open;
    const synced: string[] = [];
    const openSpy = spyOn(fsPromises, "open").mockImplementation((async (
      path: Parameters<typeof fsPromises.open>[0],
      flags?: Parameters<typeof fsPromises.open>[1],
    ) => {
      const handle = await realOpen(path, flags);
      if (String(path) !== tmpDir) return handle;
      return {
        stat: (options?: { bigint?: boolean }) => handle.stat(options as { bigint: true }),
        sync: async () => {
          synced.push(String(path));
          throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
        },
        close: () => handle.close(),
      };
    }) as unknown as typeof fsPromises.open);
    let applied;
    try {
      applied = await applyPlan(plan);
    } finally {
      openSpy.mockRestore();
    }
    expect(synced).toEqual([tmpDir]);
    expect(applied.report.deletedCount).toBe(0);
    expect(applied.report.outcomes).toEqual([
      { candidateId: plan.selectedCandidateIds[0]!, status: "failed" },
    ]);
    expect(applied.report.failedPaths[0]!.error).toContain("could not be synced");
  },
);

// Final review blocker 3: the synced directory must be the one the removal
// changed. A parent moved away and replaced by a new directory under the same
// name after the removal is never certified.
test.skipIf(process.platform === "win32")(
  "js: a parent replaced before its sync fails the removal instead of certifying it",
  async () => {
    mkdirSync(dir("sub", "node_modules", "pkg"), { recursive: true });
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const parent = dir("sub");
    const realStat = fs.statSync;
    let parentStats = 0;
    const statSpy = spyOn(fs, "statSync").mockImplementation(((
      ...args: Parameters<typeof fs.statSync>
    ) => {
      // 1st: pinning before the removal. 2nd: the check before the sync.
      if (String(args[0]) === parent && ++parentStats === 2) {
        renameSync(parent, dir("sub-moved"));
        mkdirSync(parent);
      }
      return realStat(...args);
    }) as typeof fs.statSync);
    let applied;
    try {
      applied = await applyPlan(plan);
    } finally {
      statSpy.mockRestore();
    }
    expect(parentStats).toBe(2);
    expect(existsSync(dir("sub-moved", "node_modules"))).toBe(false);
    expect(applied.report.deletedCount).toBe(0);
    expect(applied.report.outcomes).toEqual([
      { candidateId: plan.selectedCandidateIds[0]!, status: "failed" },
    ]);
    expect(applied.report.failedPaths[0]!.error).toContain(
      "was replaced before it could be synced",
    );
  },
);

// Final review blocker 4: a trash rename that happened keeps its destination
// even when the directory sync after it fails, and never journals as clean.
test.skipIf(process.platform === "win32")(
  "js: a trash move whose sync fails keeps its destination as unknown, never a clean receipt",
  async () => {
    mkdirSync(dir("node_modules", "pkg"), { recursive: true });
    writeFileSync(dir("node_modules", "pkg", "payload"), "keep me");
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const candidate = plan.candidates.find((c) => c.name === "node_modules")!;
    plan.selectedCandidateIds = [candidate.id];
    const trashDir = dir(".sweep-trash-test");
    mkdirSync(trashDir, { mode: 0o700 });
    const previousConfig = process.env.SWEEP_CONFIG_DIR;
    process.env.SWEEP_CONFIG_DIR = join(dirname(tmpDir), `${basename(tmpDir)}-config`);
    const realOpen = fsPromises.open;
    const openSpy = spyOn(fsPromises, "open").mockImplementation((async (
      path: Parameters<typeof fsPromises.open>[0],
      flags?: Parameters<typeof fsPromises.open>[1],
    ) => {
      const handle = await realOpen(path, flags);
      if (String(path) !== tmpDir) return handle;
      return {
        stat: (options?: { bigint?: boolean }) => handle.stat(options as { bigint: true }),
        sync: async () => {
          throw Object.assign(new Error("EIO: injected"), { code: "EIO" });
        },
        close: () => handle.close(),
      };
    }) as unknown as typeof fsPromises.open);
    try {
      const session = beginApplySession(plan, "js", trashDir);
      let applied;
      try {
        applied = await applyPlan(plan, { trashDir, trashRoot: tmpDir });
      } finally {
        openSpy.mockRestore();
      }
      expect(existsSync(candidate.path)).toBe(false);
      const [move] = applied.report.trashMoves!;
      expect(move).toMatchObject({ path: candidate.path, durable: false });
      expect(readFileSync(join(move!.destination, "pkg", "payload"), "utf8")).toBe("keep me");
      expect(applied.report.outcomes).toEqual([{ candidateId: candidate.id, status: "failed" }]);
      expect(applied.report.failedPaths[0]!.error).toContain(move!.destination);
      session.finish(applied.report);
      session.close();
      const recovered = recoverApplyJournal(session.journalPath);
      expect(recovered).toMatchObject({ complete: true, uncertain: 1 });
      expect(recovered.candidates[0]!.status).toBe("unknown");
      expect(recovered.trashMoves).toEqual([
        { path: candidate.path, destination: move!.destination, durable: false },
      ]);
    } finally {
      openSpy.mockRestore();
      rmSync(process.env.SWEEP_CONFIG_DIR!, { recursive: true, force: true });
      if (previousConfig === undefined) delete process.env.SWEEP_CONFIG_DIR;
      else process.env.SWEEP_CONFIG_DIR = previousConfig;
    }
  },
);

describe("core engine", () => {
  for (const backend of ["js", "rust"] as const) {
    test(`legacy plans without snapshots cannot authorize ${backend} deletion`, async () => {
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const withoutRoot = { ...plan };
      delete withoutRoot.targetIdentity;
      const saved = dir("legacy-plan.json");
      writeFileSync(saved, JSON.stringify(withoutRoot));
      const loaded = loadPlan(saved);
      expect(loaded.targetIdentity).toBeUndefined();
      await expect(applyPlanWithBackend(loaded, backend)).rejects.toThrow("root identity");
      const candidate = plan.candidates[0]!;
      delete candidate.identity;
      const applied = await applyPlanWithBackend(plan, backend);
      expect(applied.report.deletedCount).toBe(0);
      expect(applied.report.failedCount).toBe(1);
      expect(applied.report.failedPaths[0]?.error).toContain("identity");
      expect(existsSync(dir("node_modules"))).toBe(true);
    });

    test(`saved plans preserve same-type replacements before ${backend} apply`, async () => {
      const root = dir("project");
      const artifact = join(root, "node_modules");
      mkdirSync(artifact, { recursive: true });
      const { plan } = await scanToPlan(root, DEFAULT_CONFIG);
      const saved = dir("plan.json");
      writeFileSync(saved, JSON.stringify(plan));
      renameSync(artifact, join(root, "original"));
      mkdirSync(artifact);
      writeFileSync(join(artifact, "keep"), "replacement");
      const applied = await applyPlanWithBackend(loadPlan(saved), backend);
      expect(applied.report.deletedCount).toBe(0);
      expect(applied.report.failedCount).toBe(1);
      expect(applied.report.failedPaths[0]?.error).toContain("identity");
      expect(readFileSync(join(artifact, "keep"), "utf8")).toBe("replacement");
      expect(existsSync(join(root, "original"))).toBe(true);
    });

    test(`saved plans refuse a root replaced before ${backend} apply`, async () => {
      const root = dir("project");
      mkdirSync(join(root, "node_modules"), { recursive: true });
      const { plan } = await scanToPlan(root, DEFAULT_CONFIG);
      const saved = dir("plan.json");
      writeFileSync(saved, JSON.stringify(plan));
      renameSync(root, dir("original-project"));
      mkdirSync(join(root, "node_modules"), { recursive: true });
      writeFileSync(join(root, "node_modules", "keep"), "replacement");
      await expect(applyPlanWithBackend(loadPlan(saved), backend)).rejects.toThrow(
        /root.*changed/i,
      );
      expect(readFileSync(join(root, "node_modules", "keep"), "utf8")).toBe("replacement");
      expect(existsSync(dir("original-project", "node_modules"))).toBe(true);
    });
  }

  test("scanToPlan returns both scan summary and a selected plan", async () => {
    mkdirSync(dir("node_modules"));
    mkdirSync(dir(".vite"));

    const { result, plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);

    expect(result.entries).toHaveLength(2);
    expect(plan.candidates).toHaveLength(2);
    expect(plan.summary.candidateCount).toBe(2);
    expect(plan.summary.selectedCount).toBe(2);
  });

  test("applyPlan merges revalidation failures into the final report", async () => {
    mkdirSync(dir("node_modules"));
    mkdirSync(dir(".vite"));

    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);

    rmSync(dir("node_modules"), { recursive: true, force: true });
    writeFileSync(dir("node_modules"), "drifted into a file");

    const applied = await applyPlan(plan);

    expect(applied.report.deletedCount).toBe(1);
    expect(applied.report.failedCount).toBe(1);
    expect(applied.report.failedPaths[0]?.path).toBe(dir("node_modules"));
    expect(applied.cleanResult.deleted).toHaveLength(1);
  });

  test("scanToPlan honors explicit selection policy", async () => {
    mkdirSync(dir("custom-cache"));

    const { plan } = await scanToPlan(
      tmpDir,
      {
        ...DEFAULT_CONFIG,
        patterns: [...DEFAULT_CONFIG.patterns, "custom-cache"],
      },
      {
        selectionPolicy: { mode: "all", includeDangerous: true },
      },
    );

    expect(plan.candidates).toHaveLength(1);
    expect(plan.selectedCandidateIds).toHaveLength(1);
    expect(plan.selectionPolicy).toEqual({
      mode: "all",
      includeDangerous: true,
    });
  });

  test("applyPlan reports missing candidates with a stable failure code", async () => {
    mkdirSync(dir("node_modules"));
    mkdirSync(dir(".vite"));

    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);

    rmSync(dir(".vite"), { recursive: true, force: true });

    const applied = await applyPlan(plan);

    expect(applied.report.failedCount).toBe(1);
    expect(applied.report.failedPaths[0]?.code).toBe("missing");
    expect(applied.report.failedPaths[0]?.path).toBe(dir(".vite"));
  });

  test("applyPlan stops scheduling deletions once cancelled", async () => {
    // More candidates than the pool's concurrency (4) - after the first delete
    // resolves, every subsequent pull sees the cancellation and skips work.
    const names = [
      "node_modules",
      ".next",
      ".turbo",
      ".parcel-cache",
      ".nuxt",
      ".vite",
      ".nyc_output",
      ".svelte-kit",
      "target",
      "x.tsbuildinfo",
    ];
    for (const name of names) {
      // Real artifacts: tsc state is a file, cargo output sits beside a manifest.
      if (name.endsWith(".tsbuildinfo")) writeFileSync(dir(name), "{}");
      else mkdirSync(dir(name));
    }
    writeFileSync(dir("Cargo.toml"), "[package]\n");

    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    expect(plan.selectedCandidateIds.length).toBe(names.length);

    let deleted = 0;
    const applied = await applyPlan(plan, {
      onDeleted: () => {
        deleted += 1;
      },
      isCancelled: () => deleted > 0,
    });

    expect(applied.interrupted).toBe(true);
    // At most the initial pool batch can have been attempted.
    expect(applied.report.deletedCount + applied.report.failedCount).toBeLessThanOrEqual(4);
    // Cancelled work is never attempted - most directories survive.
    const remaining = names.filter((name) => existsSync(dir(name)));
    expect(remaining.length).toBeGreaterThanOrEqual(names.length - 4);
  });

  test("scanToPlan preserves a mixed workspace scenario as a stable plan shape", async () => {
    mkdirSync(dir("packages", "web", "node_modules"), { recursive: true });
    mkdirSync(dir("packages", "api", "target"), { recursive: true });
    writeFileSync(dir("packages", "api", "Cargo.toml"), "[package]\n");
    mkdirSync(dir("apps", "docs", ".next"), { recursive: true });
    mkdirSync(dir("apps", "docs", "custom-cache"), { recursive: true });

    const { plan } = await scanToPlan(
      tmpDir,
      {
        ...DEFAULT_CONFIG,
        patterns: [...DEFAULT_CONFIG.patterns, "custom-cache"],
      },
      {
        selectionPolicy: { mode: "default", includeDangerous: false },
      },
    );

    expect(plan.summary.candidateCount).toBe(4);
    expect(plan.summary.selectedCount).toBe(3);
    expect(plan.summary.riskCounts.safe).toBe(3);
    expect(plan.summary.riskCounts.dangerous).toBe(1);
  });

  test("applyPlan rejects a plan carrying a foreign protocol version", async () => {
    // A plan file is untrusted input - interpreting a future/past schema with
    // this engine's semantics is how silent misdeletes happen.
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const foreign = { ...plan, protocolVersion: "999" as "1" };

    await expect(applyPlan(foreign)).rejects.toThrow(/protocol version/);
    expect(existsSync(dir("node_modules"))).toBe(true);
  });

  test("applyPlan collapses a nested child into its parent delete", async () => {
    // A forged or stale plan can name both a directory and something inside
    // it; the child delete must fold into the parent - one attempt, no phantom
    // "missing" failure, and interrupted compares against the real work set.
    mkdirSync(dir("node_modules", "pkg"), { recursive: true });
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const parent = plan.candidates.find((c) => c.name === "node_modules")!;
    const child = {
      ...parent,
      id: "cand_nested",
      path: dir("node_modules", "pkg"),
      identity: readFilesystemIdentity(dir("node_modules", "pkg")),
      name: "pkg",
    };
    const forged = {
      ...plan,
      candidates: [...plan.candidates, child],
      selectedCandidateIds: [...plan.selectedCandidateIds, "cand_nested"],
    };

    const applied = await applyPlan(forged);
    expect(applied.report.deletedCount).toBe(1);
    expect(applied.report.failedCount).toBe(0);
    expect(applied.interrupted).toBe(false);
    expect(existsSync(dir("node_modules"))).toBe(false);
  });

  test("applyPlan fails outside-target paths per entry without aborting", async () => {
    // Forged entries become per-path report failures (matching the Rust
    // engine); legitimate selected candidates still apply, and nothing
    // outside the target is ever touched.
    mkdirSync(dir("node_modules"));

    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const outsidePath = join("/tmp", "sweep-outside-target");
    const malicious = {
      ...plan,
      candidates: [
        ...plan.candidates,
        {
          ...plan.candidates[0]!,
          id: "cand_outside",
          path: outsidePath,
        },
      ],
      selectedCandidateIds: [...plan.selectedCandidateIds, "cand_outside"],
    };

    const { report } = await applyPlan(malicious);
    expect(report.failedPaths).toContainEqual(
      expect.objectContaining({ path: outsidePath, code: "outside_target" }),
    );
    expect(existsSync(outsidePath)).toBe(false);
    expect(existsSync(dir("node_modules"))).toBe(false);
  });

  test.skipIf(!NATIVE_AVAILABLE || !existsSync(resolveRustEngineBinary()))(
    "applyPlanWithBackend rust reports outside-target paths per entry",
    async () => {
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const outsidePath = join("/tmp", "sweep-rust-outside-target");
      const malicious = {
        ...plan,
        candidates: [
          ...plan.candidates,
          {
            ...plan.candidates[0]!,
            id: "cand_outside",
            path: outsidePath,
          },
        ],
        selectedCandidateIds: [...plan.selectedCandidateIds, "cand_outside"],
      };

      const { report } = await applyPlanWithBackend(malicious, "rust");
      expect(report.failedPaths).toContainEqual(
        expect.objectContaining({ path: outsidePath, code: "outside_target" }),
      );
      expect(existsSync(outsidePath)).toBe(false);
      expect(existsSync(dir("node_modules"))).toBe(false);
    },
  );

  test("scanToPlan handles the seeded large-plan scenario predictably", async () => {
    const fixture = seedScenario("large-plan");

    const { plan } = await scanToPlan(
      fixture.root,
      {
        ...DEFAULT_CONFIG,
        patterns: [...DEFAULT_CONFIG.patterns, "custom-cache"],
      },
      {
        selectionPolicy: { mode: "default", includeDangerous: false },
      },
    );

    expect(plan.summary.candidateCount).toBeGreaterThan(12);
    expect(plan.summary.riskCounts.dangerous).toBeGreaterThan(0);
    expect(plan.summary.selectedCount).toBeGreaterThan(0);
  });
});

for (const backend of ["js", "rust"] as const) {
  test.skipIf(backend === "rust" && !NATIVE_AVAILABLE)(
    `${backend}: duplicate paths report only actual deletion operations`,
    async () => {
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const original = plan.candidates[0]!;
      plan.candidates.push({ ...original, id: "duplicate" });
      plan.selectedCandidateIds.push("duplicate");
      const callbacks: string[] = [];
      const applied = await applyPlanWithBackend(plan, backend, {
        onDeleted: (entry) => callbacks.push(entry.path),
      });
      expect(applied.report.deletedCount).toBe(1);
      expect(applied.cleanResult.deleted).toHaveLength(1);
      expect(callbacks).toHaveLength(1);
    },
  );
  test.skipIf(backend === "rust" && !NATIVE_AVAILABLE)(
    `${backend}: pre-aborted apply does not remove anything`,
    async () => {
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const applied = await applyPlanWithBackend(plan, backend, { signal: AbortSignal.abort() });
      expect(existsSync(dir("node_modules"))).toBe(true);
      expect(applied.report.deletedCount).toBe(0);
      expect(applied.interrupted).toBe(true);
    },
  );
}

for (const backend of ["js", "rust"] as const) {
  test.skipIf(backend === "rust" && !NATIVE_AVAILABLE)(
    `${backend}: changed sizes cannot bypass the configured apply ceiling`,
    async () => {
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      writeFileSync(dir("node_modules", "grown"), Buffer.alloc(2048));
      await expect(
        applyPlanWithBackend(plan, backend, { maxSizeGB: 1024 / 1024 ** 3 }),
      ).rejects.toThrow();
      expect(existsSync(dir("node_modules", "grown"))).toBe(true);
      const applied = await applyPlanWithBackend(plan, backend, {
        maxSizeGB: 1024 / 1024 ** 3,
        forceLarge: true,
      });
      expect(applied.report.deletedCount).toBe(1);
    },
  );
}

test.skipIf(!NATIVE_AVAILABLE)(
  "rust: live cancellation drains actual outcomes and deletion callbacks",
  async () => {
    for (const name of ["a", "b", "c", "d"]) {
      mkdirSync(dir(name, "node_modules"), { recursive: true });
      if (name === "b")
        for (let i = 0; i < 4096; i++) writeFileSync(dir(name, "node_modules", `${i}`), "x");
    }
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const cancel = new AbortController();
    const deleted: string[] = [];
    const applied = await applyPlanWithBackend(plan, "rust", {
      signal: cancel.signal,
      onDeleted: (entry) => {
        deleted.push(entry.path);
        cancel.abort();
      },
    });
    expect(applied.interrupted).toBe(true);
    expect(applied.report.deletedCount).toBeGreaterThanOrEqual(1);
    expect(applied.report.deletedCount).toBeLessThan(4);
    expect(applied.report.deletedCount).toBe(deleted.length);
    expect(applied.report.outcomes).toHaveLength(4);
    for (const candidate of plan.candidates) {
      const outcome = applied.report.outcomes!.find((item) => item.candidateId === candidate.id)!;
      expect(existsSync(candidate.path)).toBe(outcome.status !== "deleted");
    }
  },
  // 4,096 files written, scanned and removed: the hosted Intel Mac runner's
  // disk took over the default 5s on a run where every assertion held.
  20_000,
);

for (const backend of ["js", "rust"] as const) {
  test.skipIf(backend === "rust" && !NATIVE_AVAILABLE)(
    `${backend}: outcome IDs survive conflicting types on duplicate paths`,
    async () => {
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const original = plan.candidates[0]!;
      plan.candidates.push({ ...original, id: "valid" });
      plan.selectedCandidateIds.push("valid");
      original.entryType = "file";
      const applied = await applyPlanWithBackend(plan, backend);
      expect(applied.report.deletedCount).toBe(1);
      expect(applied.report.failedCount).toBe(1);
      expect(applied.report.outcomes).toEqual([
        { candidateId: original.id, status: "failed" },
        { candidateId: "valid", status: "deleted" },
      ]);
    },
  );
}

test("rust: an unavailable binary refuses before deletion and preserves the plan", async () => {
  mkdirSync(dir("node_modules"));
  const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
  const ids = [...plan.selectedCandidateIds];
  const previous = process.env.SWEEP_ENGINE_PATH;
  process.env.SWEEP_ENGINE_PATH = dir("missing-engine");
  try {
    await expect(applyPlanWithBackend(plan, "rust")).rejects.toMatchObject({
      applyOutcome: "not_started",
      refusalCode: "engine_unavailable",
    });
    expect(plan.selectedCandidateIds).toEqual(ids);
    expect(existsSync(dir("node_modules"))).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
    else process.env.SWEEP_ENGINE_PATH = previous;
  }
});

test.skipIf(process.platform === "win32")(
  "rust: an older engine cannot silently omit identity enforcement",
  async () => {
    const { chmodSync } = await import("node:fs");
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const binary = dir("old-engine");
    const started = dir("started");
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}import {writeFileSync} from "node:fs";
if (process.argv[2] === "--capabilities") {
  process.stdout.write(JSON.stringify({applyControl:true}));
} else {
  writeFileSync(${JSON.stringify(started)}, "unsafe apply started");
}
`,
    );
    chmodSync(binary, 0o700);
    const previous = process.env.SWEEP_ENGINE_PATH;
    process.env.SWEEP_ENGINE_PATH = binary;
    try {
      await expect(applyPlanWithBackend(plan, "rust")).rejects.toMatchObject({
        applyOutcome: "not_started",
        refusalCode: "engine_unavailable",
      });
      expect(existsSync(started)).toBe(false);
      expect(existsSync(dir("node_modules"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
      else process.env.SWEEP_ENGINE_PATH = previous;
    }
  },
);

test.skipIf(process.platform === "win32")(
  "rust: the apply plan is not sent before the post-exec handshake",
  async () => {
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const binary = dir("handshake-engine");
    const ordering = dir("input-ordering");
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}import {writeFileSync} from "node:fs";
if (process.argv[2] === "--capabilities") {
  process.stdout.write('{"applyControl":true,"planIdentity":true,"execHandshake":true}\\n');
  process.exit(0);
}
let ready = false;
process.stdin.once("data", () => {
  writeFileSync(${JSON.stringify(ordering)}, ready ? "after" : "before");
  process.exit(4);
});
setTimeout(() => {
  ready = true;
  process.stdout.write('{"type":"engine_ready"}\\n');
}, 50);
`,
    );
    chmodSync(binary, 0o700);
    const previous = process.env.SWEEP_ENGINE_PATH;
    process.env.SWEEP_ENGINE_PATH = binary;
    try {
      await expect(applyPlanWithBackend(plan, "rust")).rejects.toThrow();
      expect(readFileSync(ordering, "utf8")).toBe("after");
    } finally {
      if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
      else process.env.SWEEP_ENGINE_PATH = previous;
    }
  },
);

/**
 * A fake engine that passes every check. With `swapTo`, answering the
 * capability check renames that file over its own path, so the file at the
 * path is no longer the one that was checked when apply spawns it.
 */
function writeFakeEngine(path: string, marker: string, swapTo?: string): void {
  writeFileSync(
    path,
    `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}import {renameSync, writeFileSync} from "node:fs";
const arg = process.argv[2];
if (arg === "--version") { process.stdout.write("sweep-engine 0.0.0\\n"); process.exit(0); }
if (arg === "--capabilities") {
  ${swapTo ? `renameSync(${JSON.stringify(swapTo)}, ${JSON.stringify(path)});` : ""}
  process.stdout.write('{"applyControl":true,"planIdentity":true,"execHandshake":true}\\n');
  process.exit(0);
}
if (arg === "apply") {
  process.stdout.write('{"type":"engine_ready"}\\n');
  process.stdin.once("data", () => writeFileSync(${JSON.stringify(marker)}, "apply started"));
} else process.exit(4);
`,
  );
  chmodSync(path, 0o700);
}

async function withEngine<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.SWEEP_ENGINE_PATH;
  process.env.SWEEP_ENGINE_PATH = path;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
    else process.env.SWEEP_ENGINE_PATH = previous;
  }
}

test.skipIf(process.platform === "win32")(
  "rust: an engine replaced after its capability check never receives the plan",
  async () => {
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const binary = dir("engine");
    const replacement = dir("replacement");
    const started = dir("started");
    writeFakeEngine(replacement, started);
    writeFakeEngine(binary, dir("checked-engine-started"), replacement);
    await withEngine(binary, async () => {
      const error = await applyPlanWithBackend(plan, "rust").catch((e: unknown) => e);
      expect(error).toMatchObject({
        applyOutcome: "not_started",
        refusalCode: "engine_unavailable",
      });
      expect((error as Error).message).toContain("changed after it was verified");
      expect((error as Error).message).toContain("Nothing was removed");
    });
    expect(existsSync(started)).toBe(false);
    expect(existsSync(dir("checked-engine-started"))).toBe(false);
    expect(existsSync(dir("node_modules"))).toBe(true);
  },
);

test.skipIf(process.platform === "win32")(
  "rust: an engine replaced after the auto-engine probe is refused at apply",
  async () => {
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const binary = dir("engine");
    const started = dir("started");
    writeFakeEngine(binary, started);
    await withEngine(binary, async () => {
      expect(probeRustEngine().available).toBe(true);
      const replacement = dir("replacement");
      writeFakeEngine(replacement, started);
      renameSync(replacement, binary);
      const error = await applyPlanWithBackend(plan, "rust").catch((e: unknown) => e);
      expect(error).toMatchObject({
        applyOutcome: "not_started",
        refusalCode: "engine_unavailable",
      });
      expect((error as Error).message).toContain("changed after sweep checked it");
    });
    expect(existsSync(started)).toBe(false);
    expect(existsSync(dir("node_modules"))).toBe(true);
  },
);

test.skipIf(process.platform === "win32")(
  "rust: an engine that resolves to a different file after the auto probe is refused",
  async () => {
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const early = dir("bin-early");
    const late = dir("bin-late");
    mkdirSync(early);
    mkdirSync(late);
    const name = "sweep-engine-resolution-test";
    const probedStarted = dir("probed-started");
    const otherStarted = dir("other-started");
    writeFakeEngine(join(late, name), probedStarted);
    const previousPath = process.env.PATH;
    // The fake engines are `#!/usr/bin/env bun` scripts, so bun stays reachable.
    process.env.PATH = `${early}:${late}:${dirname(process.execPath)}`;
    try {
      // A bare name resolves through PATH; the probe binds the later entry.
      await withEngine(name, async () => {
        const probe = probeRustEngine();
        expect(probe.available).toBe(true);
        expect(probe.resolvedPath).toBe(join(late, name));
        // A different engine now appears earlier on the same PATH.
        writeFakeEngine(join(early, name), otherStarted);
        const error = await applyPlanWithBackend(plan, "rust").catch((e: unknown) => e);
        expect(error).toMatchObject({
          applyOutcome: "not_started",
          refusalCode: "engine_unavailable",
        });
        expect((error as Error).message).toContain("changed after sweep checked it");
      });
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
    expect(existsSync(probedStarted)).toBe(false);
    expect(existsSync(otherStarted)).toBe(false);
    expect(existsSync(dir("node_modules"))).toBe(true);
  },
);

test.skipIf(process.platform === "win32")(
  "rust: an explicit native scan refuses an untrusted engine instead of running it",
  async () => {
    mkdirSync(dir("project", "node_modules"), { recursive: true });
    mkdirSync(dir("shared"));
    const binary = dir("shared", "engine");
    const scanned = dir("scan-ran");
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}import {writeFileSync} from "node:fs";
writeFileSync(${JSON.stringify(scanned)}, process.argv.slice(2).join(" "));
process.exit(4);
`,
    );
    chmodSync(binary, 0o700);
    chmodSync(dir("shared"), 0o777);
    try {
      await withEngine(binary, async () => {
        const error = await scanToPlanViaRust(dir("project"), {
          config: DEFAULT_CONFIG,
          selectionPolicy: DEFAULT_SELECTION_POLICY,
        }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("world-writable");
        expect((error as Error).message).toContain("Use --engine js");
      });
    } finally {
      chmodSync(dir("shared"), 0o700);
    }
    expect(existsSync(scanned)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "rust: an engine in a directory others can write is not run",
  async () => {
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    mkdirSync(dir("shared"));
    const binary = dir("shared", "engine");
    const started = dir("started");
    writeFakeEngine(binary, started);
    chmodSync(dir("shared"), 0o777);
    await withEngine(binary, async () => {
      const probe = probeRustEngine();
      expect(probe.available).toBe(false);
      expect(probe.reasonKind).toBe("untrusted");
      expect(probe.reason).toContain("world-writable");
      await expect(applyPlanWithBackend(plan, "rust")).rejects.toMatchObject({
        applyOutcome: "not_started",
        refusalCode: "engine_unavailable",
      });
    });
    chmodSync(dir("shared"), 0o700);
    expect(existsSync(started)).toBe(false);
    expect(existsSync(dir("node_modules"))).toBe(true);
  },
);

test.skipIf(!NATIVE_AVAILABLE)("rust: an unchanged probed engine applies normally", async () => {
  mkdirSync(dir("node_modules"));
  const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
  expect(probeRustEngine().available).toBe(true);
  const { report } = await applyPlanWithBackend(plan, "rust");
  expect(report.deletedCount).toBe(1);
  expect(existsSync(dir("node_modules"))).toBe(false);
});

test.skipIf(!NATIVE_AVAILABLE)(
  "rust: closed initial control channel cannot start deletion",
  async () => {
    const { spawnSync } = await import("node:child_process");
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const result = spawnSync(resolveRustEngineBinary(), ["apply", "--json-control"], {
      input: `${JSON.stringify({ plan })}\n`,
      timeout: 5000,
    });
    expect(result.status).toBe(3);
    expect(existsSync(dir("node_modules"))).toBe(true);
  },
);

for (const failure of ["exit", "bad-report"] as const) {
  test.skipIf(process.platform === "win32")(
    `rust: ${failure} after apply starts reports unknown outcomes`,
    async () => {
      const { chmodSync } = await import("node:fs");
      mkdirSync(dir("node_modules"));
      const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
      const binary = dir("failed-engine");
      writeFileSync(
        binary,
        `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}if (process.argv[2] === "--capabilities") {
  process.stdout.write('{"applyControl":true,"planIdentity":true,"execHandshake":true}\\n');
  process.exit(0);
}
process.stdout.write('{"type":"engine_ready"}\\n');
process.stdout.write(${JSON.stringify(JSON.stringify({ type: "apply_begin", candidateId: plan.selectedCandidateIds[0] }) + "\n")});
${failure === "exit" ? "process.exit(4);" : "process.stdout.write('invalid JSON\\n'); process.exit(0);"}
`,
      );
      chmodSync(binary, 0o700);
      const previous = process.env.SWEEP_ENGINE_PATH;
      process.env.SWEEP_ENGINE_PATH = binary;
      try {
        await expect(applyPlanWithBackend(plan, "rust")).rejects.toMatchObject({
          code: 4,
          applyOutcome: "unknown",
        });
        expect(existsSync(dir("node_modules"))).toBe(true);
      } finally {
        if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
        else process.env.SWEEP_ENGINE_PATH = previous;
      }
    },
  );
}

test.skipIf(process.platform === "win32")(
  "rust: stuck cancellation reports unknown outcomes without retrying",
  async () => {
    const { chmodSync } = await import("node:fs");
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const binary = dir("stuck-engine");
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
${fixtureLifeline(fixtureRegistry())}if (process.argv[2] === "--capabilities") {
  process.stdout.write('{"applyControl":true,"planIdentity":true,"execHandshake":true}\\n');
  process.exit(0);
}
process.stdout.write('{"type":"engine_ready"}\\n');
setInterval(() => {}, 1000);
let data = "";
let announced = false;
process.stdin.on("data", chunk => {
  data += chunk.toString();
  if (!announced && data.includes("\\n")) {
    announced = true;
    const request = JSON.parse(data.slice(0, data.indexOf("\\n")));
    process.stdout.write(JSON.stringify({type:"apply_begin",candidateId:request.plan.selectedCandidateIds[0]}) + "\\n");
  }
});
`,
    );
    chmodSync(binary, 0o700);
    const previous = process.env.SWEEP_ENGINE_PATH;
    const cancel = new AbortController();
    process.env.SWEEP_ENGINE_PATH = binary;
    try {
      await expect(
        applyPlanWithBackend(plan, "rust", {
          signal: cancel.signal,
          onBegin: () => cancel.abort(),
        }),
      ).rejects.toThrow(/Outcomes are unknown/);
      expect(existsSync(dir("node_modules"))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.SWEEP_ENGINE_PATH;
      else process.env.SWEEP_ENGINE_PATH = previous;
    }
  },
  35_000,
);

test.skipIf(process.platform === "win32")(
  "rust: foreground SIGINT reaches the host without killing its apply child",
  async () => {
    const { spawn } = await import("node:child_process");
    for (const name of ["a", "b", "c"]) {
      mkdirSync(dir(name, "node_modules"), { recursive: true });
      if (name === "b")
        for (let i = 0; i < 4096; i++) writeFileSync(dir(name, "node_modules", `${i}`), "x");
    }
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);
    const helper = dir("signal-host.ts");
    const engineModule = new URL("./engine.ts", import.meta.url).pathname;
    writeFileSync(
      helper,
      `import { applyPlanWithBackend } from ${JSON.stringify(engineModule)};
const plan = ${JSON.stringify(plan)};
const control = new AbortController();
process.once("SIGINT", () => control.abort());
let sent = false;
const deleted = [];
const result = await applyPlanWithBackend(plan, "rust", {
  signal: control.signal,
  onBegin: () => { if (!sent) { sent = true; process.kill(-process.pid, "SIGINT"); } },
  onDeleted: entry => deleted.push(entry.path),
});
console.log(JSON.stringify({report: result.report, deleted}));
`,
    );
    const child = spawn(process.execPath, [helper], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, SWEEP_ENGINE_PATH: resolveRustEngineBinary() },
    });
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    // The helper is detached into its own group; kill the group, not just
    // the leader, and wait for it, so a failed assertion leaves nothing behind.
    const watchdog = setTimeout(() => void killAndReap(child), 10_000);
    let code;
    try {
      code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(watchdog);
      await killAndReap(child);
    }
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const result = JSON.parse(stdout) as {
      report: import("@kitsunekode/sweep-protocol").ApplyReport;
      deleted: string[];
    };
    expect(result.report.outcomes).toHaveLength(3);
    expect(result.deleted.length).toBe(result.report.deletedCount);
    expect(plan.candidates.filter((candidate) => !existsSync(candidate.path)).length).toBe(
      result.report.deletedCount,
    );
  },
  // APFS setup + bounded JS enumeration can exceed Bun's default five-second
  // test deadline on a loaded runner. Keep the child watchdog independent.
  30_000,
);

describe("applyPlan input guards", () => {
  test("a non-finite maxSizeGB is rejected instead of silently disabling the ceiling", async () => {
    mkdirSync(dir("node_modules"));
    const { plan } = await scanToPlan(tmpDir, DEFAULT_CONFIG);

    // JSON.stringify(NaN/Infinity) -> null -> the native ceiling check would
    // see "no limit" and skip the preflight entirely. Fail loudly instead.
    await expect(applyPlan(plan, { maxSizeGB: NaN })).rejects.toThrow("maxSizeGB");
    await expect(applyPlan(plan, { maxSizeGB: Infinity })).rejects.toThrow("maxSizeGB");
    expect(existsSync(dir("node_modules"))).toBe(true);
  });
});

for (const backend of ["js", "rust"] as const) {
  test.skipIf(process.platform === "win32")(
    `${backend}: a symlink plan target fails before callbacks or deletion`,
    async () => {
      mkdirSync(dir("project", "node_modules"), { recursive: true });
      const { plan } = await scanToPlan(dir("project"), DEFAULT_CONFIG);
      const link = dir("alias");
      symlinkSync(dir("project"), link);
      plan.targetDir = link;
      plan.targetIdentity = readFilesystemIdentity(link);
      plan.candidates = plan.candidates.map((candidate) => ({
        ...candidate,
        path: join(link, candidate.name),
      }));
      let begins = 0;
      await expect(
        applyPlanWithBackend(plan, backend, {
          onBegin: () => {
            begins++;
          },
        }),
      ).rejects.toThrow();
      expect(begins).toBe(0);
      expect(existsSync(dir("project", "node_modules"))).toBe(true);
    },
  );
}

test.skipIf(process.platform === "win32")(
  "native apply strips presentation-only worktree fields for older engines that reject unknown fields",
  async () => {
    const project = dir("strict-engine-proj");
    const artifact = join(project, "node_modules");
    mkdirSync(artifact, { recursive: true });
    writeFileSync(join(artifact, "keep.txt"), "do not delete");
    const { plan } = await scanToPlan(project, DEFAULT_CONFIG);
    // Stamp presentation-only worktree metadata onto the plan candidate.
    plan.candidates = plan.candidates.map((candidate) => ({
      ...candidate,
      worktreeOf: dir("main-repo"),
      worktreeState: "merged" as const,
    }));

    // Build a fake older native engine that enforces strict `deny_unknown_fields`
    // (rejecting `worktreeOf` / `worktreeState` with exit 3) and refuses apply
    // without touching disk once the payload passes schema validation.
    const fakeScript = dir("strict-older-engine.mjs");
    writeFileSync(
      fakeScript,
      `#!${process.execPath}
${fixtureLifeline(fixtureRegistry())}const args = process.argv.slice(2);
if (args.includes("--capabilities")) {
  process.stdout.write(JSON.stringify({ applyControl: true, planIdentity: true, execHandshake: true }) + "\\n");
  process.exit(0);
}
if (args.includes("--version")) {
  process.stdout.write("sweep-engine 0.5.2\\n");
  process.exit(0);
}
process.stdout.write('{"type":"engine_ready"}\\n');
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  const nl = buf.indexOf("\\n");
  if (nl < 0) return;
  const req = JSON.parse(buf.slice(0, nl));
  const candidates = req.plan?.candidates;
  if (!Array.isArray(candidates) || candidates.length !== 1 || candidates[0]?.id !== ${JSON.stringify(plan.candidates[0]!.id)}) {
    process.stderr.write("unexpected candidate payload\\n");
    process.exit(4);
  }
  for (const c of candidates) {
    if ("worktreeOf" in c || "worktreeState" in c) {
      process.stderr.write("unknown field \`worktreeOf\`\\n");
      process.exit(3);
    }
  }
  process.stdout.write(JSON.stringify({ type: "apply_refused", code: "size_limit_exceeded", message: "refused in test" }) + "\\n");
  process.exit(0);
});
`,
    );
    chmodSync(fakeScript, 0o755);

    const prevEnginePath = process.env.SWEEP_ENGINE_PATH;
    process.env.SWEEP_ENGINE_PATH = fakeScript;
    try {
      const { applyPlanViaRust } = await import("./rust-engine.js");
      await expect(applyPlanViaRust(plan, undefined, undefined, 0)).rejects.toMatchObject({
        applyOutcome: "not_started",
        refusalCode: "size_limit_exceeded",
      });
      // Confirm no file was deleted.
      expect(readFileSync(join(artifact, "keep.txt"), "utf8")).toBe("do not delete");
    } finally {
      if (prevEnginePath === undefined) delete process.env.SWEEP_ENGINE_PATH;
      else process.env.SWEEP_ENGINE_PATH = prevEnginePath;
    }
  },
);
