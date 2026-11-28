import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatIdle, parseIdleDuration, ProjectActivityIndex } from "./project-activity.js";
import { applyPlanInsights, restrictSelectionToIdle } from "./planner.js";
import { summarizeStatus } from "./status.js";
import {
  DEFAULT_SELECTION_POLICY,
  PROTOCOL_VERSION,
  type ScanPlan,
} from "@kitsunekode/sweep-protocol";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-26T12:00:00Z");
let root: string;
/** Windows needs elevation or developer mode for symlinks; skip there. */
const canSymlink = process.platform !== "win32";
const at = (path: string, daysAgo: number) => {
  const when = new Date(NOW - daysAgo * DAY);
  utimesSync(path, when, when);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sweep-activity-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("project activity", () => {
  test("a rebuild does not make a project look active; editing its files does", () => {
    const project = join(root, "app");
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "node_modules"));
    writeFileSync(join(project, "package.json"), "{}");
    at(join(project, "package.json"), 90);
    at(join(project, "src"), 120);
    at(join(project, "node_modules"), 0); // reinstalled today
    const activity = new ProjectActivityIndex(new Set([join(project, "node_modules")]), NOW);
    const result = activity.forArtifact(join(project, "node_modules"));
    expect(result.root).toBe(project);
    expect(result.confidence).toBe("proven");
    expect(Math.round((NOW - result.activeMs!) / DAY)).toBe(90);
  });

  test("in-place edits to nested source files keep the project active even when top-level dirs are old", () => {
    const project = join(root, "nested-app");
    const deepDir = join(project, "src", "components", "forms");
    mkdirSync(deepDir, { recursive: true });
    mkdirSync(join(project, "node_modules"));
    writeFileSync(join(project, "package.json"), "{}");
    const editedFile = join(deepDir, "Login.tsx");
    writeFileSync(editedFile, "export const Login = () => null;");

    // Simulate editing Login.tsx in-place without bumping parent directory mtimes.
    at(join(project, "package.json"), 90);
    at(join(project, "src"), 90);
    at(join(project, "src", "components"), 90);
    at(deepDir, 90);
    at(editedFile, 2);
    at(join(project, "node_modules"), 0);

    const activity = new ProjectActivityIndex(new Set([join(project, "node_modules")]), NOW);
    const result = activity.forArtifact(join(project, "node_modules"));
    expect(result.root).toBe(project);
    expect(result.confidence).toBe("proven");
    expect(Math.round((NOW - result.activeMs!) / DAY)).toBe(2);
  });

  test("direct marker probes find .git and package.json even when a folder has >300 entries", () => {
    const project = join(root, "crowded");
    mkdirSync(join(project, ".git", "logs"), { recursive: true });
    mkdirSync(join(project, "packages", "sub", "node_modules"), { recursive: true });
    for (let i = 0; i < 300; i += 1) {
      const f = join(project, `entry-${String(i).padStart(3, "0")}.txt`);
      writeFileSync(f, "x");
      at(f, 60);
    }
    writeFileSync(join(project, "package.json"), "{}");
    writeFileSync(join(project, ".git", "index"), "");
    at(join(project, "package.json"), 60);
    at(join(project, ".git", "index"), 5);
    at(join(project, "packages"), 60);
    at(join(project, "packages", "sub"), 60);

    const activity = new ProjectActivityIndex(
      new Set([join(project, "packages", "sub", "node_modules")]),
      NOW,
    );
    const result = activity.forArtifact(join(project, "packages", "sub", "node_modules"));
    expect(result.root).toBe(project);
    expect(result.confidence).toBe("proven");
    expect(Math.round((NOW - result.activeMs!) / DAY)).toBe(5);
  });

  test("projectRoot() and gitActivity() stop at $HOME and never adopt home manifests or dotfiles .git", () => {
    const fakeHome = join(root, "fake-home");
    const scratch = join(fakeHome, "scratch");
    const artifact = join(scratch, "node_modules");
    mkdirSync(join(fakeHome, ".git"), { recursive: true });
    mkdirSync(artifact, { recursive: true });
    writeFileSync(join(fakeHome, "package.json"), "{}");
    writeFileSync(join(fakeHome, ".git", "index"), "");
    writeFileSync(join(scratch, "notes.txt"), "hi");
    at(join(fakeHome, "package.json"), 1);
    at(join(fakeHome, ".git", "index"), 1);
    at(join(scratch, "notes.txt"), 50);

    const activity = new ProjectActivityIndex(new Set([artifact]), NOW, { homeDir: fakeHome });
    const result = activity.forArtifact(artifact);
    expect(result.root).toBe(scratch);
    expect(result.confidence).toBe("proven");
    expect(Math.round((NOW - result.activeMs!) / DAY)).toBe(50);
  });

  test("D4: exceeding nested walk bounds (entries, dirs, depth) yields unknown activity", () => {
    const project = join(root, "bounded");
    mkdirSync(join(project, "src", "a", "b", "c"), { recursive: true });
    mkdirSync(join(project, "node_modules"));
    writeFileSync(join(project, "package.json"), "{}");
    writeFileSync(join(project, "src", "a", "b", "c", "leaf.ts"), "export {};");
    at(join(project, "package.json"), 90);
    at(join(project, "src"), 90);
    at(join(project, "src", "a"), 90);
    at(join(project, "src", "a", "b"), 90);
    at(join(project, "src", "a", "b", "c"), 90);
    at(join(project, "src", "a", "b", "c", "leaf.ts"), 90);

    const artifact = join(project, "node_modules");
    const depthCapped = new ProjectActivityIndex(new Set([artifact]), NOW, { maxDepth: 2 });
    expect(depthCapped.forArtifact(artifact)).toEqual({
      root: project,
      activeMs: undefined,
      confidence: "unknown",
    });

    const entryCapped = new ProjectActivityIndex(new Set([artifact]), NOW, { maxEntries: 2 });
    expect(entryCapped.forArtifact(artifact)).toEqual({
      root: project,
      activeMs: undefined,
      confidence: "unknown",
    });

    const dirCapped = new ProjectActivityIndex(new Set([artifact]), NOW, { maxDirs: 2 });
    expect(dirCapped.forArtifact(artifact)).toEqual({
      root: project,
      activeMs: undefined,
      confidence: "unknown",
    });
  });

  test("D4: unreadable subdirectory yields unknown activity", () => {
    if (
      process.platform === "win32" ||
      (typeof process.geteuid === "function" && process.geteuid() === 0)
    ) {
      return;
    }
    const project = join(root, "unreadable");
    const secret = join(project, "src", "secret");
    mkdirSync(secret, { recursive: true });
    mkdirSync(join(project, "node_modules"));
    writeFileSync(join(project, "package.json"), "{}");
    at(join(project, "package.json"), 90);
    at(join(project, "src"), 90);
    chmodSync(secret, 0o000);
    try {
      const artifact = join(project, "node_modules");
      const activity = new ProjectActivityIndex(new Set([artifact]), NOW);
      expect(activity.forArtifact(artifact)).toEqual({
        root: project,
        activeMs: undefined,
        confidence: "unknown",
      });
    } finally {
      chmodSync(secret, 0o755);
    }
  });

  test("D4: directory with only ignored artifacts has unknown activity", () => {
    const project = join(root, "empty-proj");
    const artifact = join(project, "node_modules");
    mkdirSync(artifact, { recursive: true });
    const activity = new ProjectActivityIndex(new Set([artifact]), NOW);
    expect(activity.forArtifact(artifact)).toEqual({
      root: project,
      activeMs: undefined,
      confidence: "unknown",
    });
  });

  test.skipIf(!canSymlink)(
    "D4: a symlinked source directory is not followed, so activity is unknown",
    () => {
      const shared = join(root, "shared", "src");
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, "lib.ts"), "export {};");
      at(join(shared, "lib.ts"), 1); // the real edit, behind the link
      at(shared, 90);

      const project = join(root, "linked");
      mkdirSync(join(project, "node_modules"), { recursive: true });
      writeFileSync(join(project, "package.json"), "{}");
      symlinkSync(join("..", "shared", "src"), join(project, "src"));
      at(join(project, "package.json"), 90);
      const linkTime = new Date(NOW - 90 * DAY);
      lutimesSync(join(project, "src"), linkTime, linkTime);

      const artifact = join(project, "node_modules");
      const activity = new ProjectActivityIndex(new Set([artifact]), NOW);
      expect(activity.forArtifact(artifact)).toEqual({
        root: project,
        activeMs: undefined,
        confidence: "unknown",
      });
    },
  );

  test.skipIf(!canSymlink)("a symlinked file counts its target's mtime", () => {
    const real = join(root, "dotfiles", "tsconfig.json");
    mkdirSync(join(root, "dotfiles"));
    writeFileSync(real, "{}");
    at(real, 1);

    const project = join(root, "linked-file");
    mkdirSync(join(project, "node_modules"), { recursive: true });
    writeFileSync(join(project, "package.json"), "{}");
    symlinkSync(real, join(project, "tsconfig.json"));
    at(join(project, "package.json"), 90);
    const linkTime = new Date(NOW - 90 * DAY);
    lutimesSync(join(project, "tsconfig.json"), linkTime, linkTime);

    const artifact = join(project, "node_modules");
    const result = new ProjectActivityIndex(new Set([artifact]), NOW).forArtifact(artifact);
    expect(result.confidence).toBe("proven");
    expect(Math.round((NOW - result.activeMs!) / DAY)).toBe(1);
  });

  test("D4: a future-dated edit is dropped, so activity is unknown rather than idle", () => {
    const project = join(root, "skewed");
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "node_modules"));
    writeFileSync(join(project, "package.json"), "{}");
    writeFileSync(join(project, "src", "index.ts"), "export {};");
    at(join(project, "package.json"), 90);
    at(join(project, "src"), 90);
    const future = new Date(NOW + 2 * 3_600_000);
    utimesSync(join(project, "src", "index.ts"), future, future); // only edit: now + 2h

    const artifact = join(project, "node_modules");
    const activity = new ProjectActivityIndex(new Set([artifact]), NOW);
    expect(activity.forArtifact(artifact)).toEqual({
      root: project,
      activeMs: undefined,
      confidence: "unknown",
    });
  });

  test("D4: a walk that runs out of time is unknown; the entry cap stops reading early", () => {
    const project = join(root, "slow");
    mkdirSync(join(project, "node_modules"), { recursive: true });
    writeFileSync(join(project, "package.json"), "{}");
    at(join(project, "package.json"), 90);
    for (let i = 0; i < 300; i += 1) {
      const file = join(project, `f-${i}.txt`);
      writeFileSync(file, "x");
      at(file, 90);
    }
    const artifact = join(project, "node_modules");

    // Each clock read advances 10 ms: a 50 ms budget runs out mid-directory.
    let fakeNow = 0;
    const slowClock = () => (fakeNow += 10);
    const timed = new ProjectActivityIndex(new Set([artifact]), NOW, {
      timeBudgetMs: 50,
      clock: slowClock,
    });
    expect(timed.forArtifact(artifact)).toEqual({
      root: project,
      activeMs: undefined,
      confidence: "unknown",
    });

    // Same tree with a frozen clock: fully walked, proven.
    const frozen = new ProjectActivityIndex(new Set([artifact]), NOW, {
      timeBudgetMs: 50,
      clock: () => 0,
    });
    const proven = frozen.forArtifact(artifact);
    expect(proven.confidence).toBe("proven");
    expect(Math.round((NOW - proven.activeMs!) / DAY)).toBe(90);

    // The entry cap stops iterating the 301-entry directory after a few reads.
    let reads = 0;
    const capped = new ProjectActivityIndex(new Set([artifact]), NOW, {
      maxEntries: 2,
      clock: () => (reads += 1),
    });
    expect(capped.forArtifact(artifact).confidence).toBe("unknown");
    expect(reads).toBeLessThan(10);
  });

  test("git activity counts, and custom-pattern artifacts never do", () => {
    const project = join(root, "svc");
    mkdirSync(join(project, ".git", "logs"), { recursive: true });
    mkdirSync(join(project, ".output"));
    writeFileSync(join(project, "go.mod"), "module x");
    writeFileSync(join(project, ".git", "index"), "");
    at(join(project, "go.mod"), 200);
    at(join(project, ".git", "index"), 3);
    at(join(project, ".output"), 0);
    const activity = new ProjectActivityIndex(new Set([join(project, ".output")]), NOW);
    expect(Math.round((NOW - activity.forArtifact(join(project, ".output")).activeMs!) / DAY)).toBe(
      3,
    );
  });

  test("durations parse strictly and format compactly", () => {
    expect(parseIdleDuration("30d")).toBe(30 * DAY);
    expect(parseIdleDuration("2w")).toBe(14 * DAY);
    expect(parseIdleDuration("3m")).toBe(90 * DAY);
    expect(() => parseIdleDuration("30")).toThrow();
    expect(() => parseIdleDuration("-1d")).toThrow();
    expect(formatIdle(NOW - 5 * 3_600_000, NOW)).toBe("5h");
    expect(formatIdle(NOW - 12 * DAY, NOW)).toBe("12d");
    expect(formatIdle(NOW - 95 * DAY, NOW)).toBe("3mo");
  });

  test("loose artifacts directly under $HOME have no projectRoot and never adopt $HOME", async () => {
    const fakeHome = join(root, "fake-home");
    const homeArtifact = join(fakeHome, "node_modules");
    mkdirSync(join(fakeHome, ".git"), { recursive: true });
    mkdirSync(homeArtifact, { recursive: true });
    writeFileSync(join(fakeHome, "package.json"), "{}");
    writeFileSync(join(fakeHome, "notes.txt"), "home edit");
    at(join(fakeHome, "package.json"), 60);
    at(join(fakeHome, "notes.txt"), 60);

    const activity = new ProjectActivityIndex(new Set([homeArtifact]), NOW, { homeDir: fakeHome });
    expect(activity.forArtifact(homeArtifact)).toEqual({
      root: undefined,
      activeMs: undefined,
      confidence: "unknown",
    });

    // Drop the uninitialized .git dir so blockGitTracked leaves ~/node_modules in the safe tier
    // (fakeHome/package.json still exists, proving home manifests are not adopted by applyPlanInsights).
    rmSync(join(fakeHome, ".git"), { recursive: true, force: true });

    const plan = await applyPlanInsights(
      {
        protocolVersion: PROTOCOL_VERSION,
        targetDir: fakeHome,
        selectionPolicy: DEFAULT_SELECTION_POLICY,
        candidates: [
          {
            id: "home-nm",
            path: homeArtifact,
            name: "node_modules",
            kind: "node_modules",
            estimatedBytes: 4096,
            isSymlink: false,
            entryType: "directory",
            riskTier: "safe",
            reasons: ["default-pattern"],
            selectedByDefault: true,
          },
        ],
        summary: {
          candidateCount: 1,
          estimatedTotalBytes: 4096,
          scannedDirs: 1,
          exact: false,
          selectedCount: 1,
          riskCounts: { safe: 1, caution: 0, dangerous: 0, blocked: 0 },
        },
        selectedCandidateIds: ["home-nm"],
        createdAt: "2026-10-26T12:00:00.000Z",
      },
      { homeDir: fakeHome },
    );
    expect(plan.candidates[0]?.projectRoot).toBeUndefined();
    expect(plan.candidates[0]?.projectActiveMs).toBeUndefined();

    const status = summarizeStatus(plan, NOW);
    expect(status.reclaimableBytes).toBe(4096);
    expect(status.projects).toEqual([]);
    expect(status.idle.projects).toBe(0);
  });

  test("D4: resolved .git gitdir targets must exist and be a directory", () => {
    const missingTargetProj = join(root, "missing-gitdir-proj");
    mkdirSync(join(missingTargetProj, "node_modules"), { recursive: true });
    writeFileSync(join(missingTargetProj, "package.json"), "{}");
    writeFileSync(join(missingTargetProj, ".git"), "gitdir: ./does-not-exist\n");
    at(join(missingTargetProj, "package.json"), 90);
    at(join(missingTargetProj, ".git"), 90);

    const missingArtifact = join(missingTargetProj, "node_modules");
    expect(
      new ProjectActivityIndex(new Set([missingArtifact]), NOW).forArtifact(missingArtifact),
    ).toEqual({
      root: missingTargetProj,
      activeMs: undefined,
      confidence: "unknown",
    });

    const fileTargetProj = join(root, "file-gitdir-proj");
    mkdirSync(join(fileTargetProj, "node_modules"), { recursive: true });
    writeFileSync(join(fileTargetProj, "package.json"), "{}");
    writeFileSync(join(fileTargetProj, "not-a-dir"), "x");
    writeFileSync(join(fileTargetProj, ".git"), "gitdir: ./not-a-dir\n");
    at(join(fileTargetProj, "package.json"), 90);
    at(join(fileTargetProj, "not-a-dir"), 90);
    at(join(fileTargetProj, ".git"), 90);

    const fileArtifact = join(fileTargetProj, "node_modules");
    expect(
      new ProjectActivityIndex(new Set([fileArtifact]), NOW).forArtifact(fileArtifact),
    ).toEqual({
      root: fileTargetProj,
      activeMs: undefined,
      confidence: "unknown",
    });
  });

  test("D4: queued subdirectories swapped before opendir fail revalidation (symlink or dev/ino change)", () => {
    const setupSwapProject = (name: string) => {
      const project = join(root, name);
      const sub = join(project, "src");
      mkdirSync(sub, { recursive: true });
      mkdirSync(join(project, "node_modules"), { recursive: true });
      writeFileSync(join(project, "package.json"), "{}");
      writeFileSync(join(sub, "old.ts"), "export {};");
      at(join(sub, "old.ts"), 90);
      at(sub, 90);
      at(join(project, "package.json"), 90);
      return { project, sub, artifact: join(project, "node_modules") };
    };

    if (canSymlink) {
      const { project, sub, artifact } = setupSwapProject("swap-symlink");
      const backup = join(root, "swap-symlink-old-src");
      const external = join(root, "external-active");
      mkdirSync(external, { recursive: true });
      writeFileSync(join(external, "hot.ts"), "export const x = 1;");
      at(join(external, "hot.ts"), 1);

      let clockCalls = 0;
      const activity = new ProjectActivityIndex(new Set([artifact]), NOW, {
        clock: () => {
          clockCalls += 1;
          // At root depth: call 1 = deadline init; calls 2-4 = before reading the 3 entries
          // (package.json, node_modules, src); call 5 = all root entries read/queued, before `src` opens.
          if (clockCalls === 5) {
            renameSync(sub, backup);
            symlinkSync(external, sub);
          }
          return 0;
        },
      });
      expect(activity.forArtifact(artifact)).toEqual({
        root: project,
        activeMs: undefined,
        confidence: "unknown",
      });
    }

    const { project: inoProj, sub: inoSub, artifact: inoArtifact } = setupSwapProject("swap-ino");
    const inoBackup = join(root, "swap-ino-old-src");
    let inoClockCalls = 0;
    const inoActivity = new ProjectActivityIndex(new Set([inoArtifact]), NOW, {
      clock: () => {
        inoClockCalls += 1;
        if (inoClockCalls === 5) {
          renameSync(inoSub, inoBackup);
          mkdirSync(inoSub, { recursive: true });
          at(inoSub, 90);
        }
        return 0;
      },
    });
    expect(inoActivity.forArtifact(inoArtifact)).toEqual({
      root: inoProj,
      activeMs: undefined,
      confidence: "unknown",
    });
  });
});

describe("--idle selection", () => {
  test("keeps idle projects selected, drops active and unknown ones", () => {
    const candidate = (id: string, projectActiveMs?: number) => ({
      id,
      path: `/w/${id}/node_modules`,
      name: "node_modules",
      kind: "node_modules",
      estimatedBytes: 1,
      isSymlink: false,
      entryType: "directory",
      riskTier: "safe",
      reasons: [],
      selectedByDefault: true,
      ...(projectActiveMs === undefined ? {} : { projectActiveMs }),
    });
    const plan = {
      candidates: [candidate("old", NOW - 60 * DAY), candidate("hot", NOW - DAY), candidate("unk")],
      selectedCandidateIds: ["old", "hot", "unk"],
      summary: { selectedCount: 3 },
    } as unknown as ScanPlan;
    const idle = restrictSelectionToIdle(plan, 30 * DAY, NOW);
    expect(idle.selectedCandidateIds).toEqual(["old"]);
    expect(idle.summary.selectedCount).toBe(1);
  });
});
