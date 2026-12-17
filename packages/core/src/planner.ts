import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { mapPool } from "./async-pool.js";
import { gitTrackedPathsAsync, type NestedGitCheckStatus } from "./git-tracked.js";
import { ProjectActivityIndex } from "./project-activity.js";
import { getScanNestedGitHints } from "./scanner.js";
import { WorktreeIndex, type WorktreeInfo } from "./worktree-info.js";

export const GIT_TRACKED_REASON = "git-tracked";
export const TRACKED_STATUS_UNKNOWN_REASON = "tracked-status-unknown";
export const CONTAINS_GIT_REPOSITORY_REASON = "contains-git-repository";
import type {
  PathFailure,
  RiskTier,
  ScanCandidate,
  ScanEntry,
  ScanPlan,
  ScanResult,
  SelectionPolicy,
} from "@kitsunekode/sweep-protocol";
import {
  candidateKindFromName,
  DEFAULT_SELECTION_POLICY,
  PROTOCOL_VERSION,
} from "@kitsunekode/sweep-protocol";
import {
  enrichCandidates,
  SYMLINK_ALIAS_REASON,
  WORKSPACE_STUB_REASON,
} from "./candidate-insights.js";
import { catalogMatchFor } from "./catalog.js";
import {
  artifactContextReason,
  CLOUD_SYNC_REASON,
  isInsideCloudSyncDir,
} from "./classification.js";
import { identityFromStat, sameFilesystemIdentity } from "./filesystem-identity.js";
import {
  GuardrailError,
  hasCanonicalPathSpelling,
  isPathWithinRoot,
  isSameResolvedPath,
  isProtectedProjectName,
  pathHasProtectedVcsSegment,
} from "./guardrails.js";

export interface PlanInsightsOptions {
  signal?: AbortSignal;
  /** Pre-computed nested-`.git` hints from sizing walks (`found` / `not_found`). */
  nestedGitHints?: ReadonlyMap<string, NestedGitCheckStatus>;
  /** True when the native scan already classified git-tracked / nested-`.git` candidates. */
  skipGitTracked?: boolean;
  /** True when the bound native scan already computed `projectRoot` and `projectActiveMs`. */
  skipProjectActivity?: boolean;
}

export async function buildPlan(
  targetDir: string,
  result: ScanResult,
  selectionPolicy: SelectionPolicy = DEFAULT_SELECTION_POLICY,
  options?: PlanInsightsOptions,
): Promise<ScanPlan> {
  const candidates = result.entries.map((entry) => toCandidate(entry));
  const nestedGitHints = options?.nestedGitHints ?? getScanNestedGitHints(result);

  return await applyPlanInsights(
    {
      protocolVersion: PROTOCOL_VERSION,
      targetDir,
      targetIdentity: result.targetIdentity,
      selectionPolicy,
      candidates,
      summary: {
        candidateCount: candidates.length,
        estimatedTotalBytes: result.estimatedTotalBytes,
        ...(result.uniqueTotalBytes !== undefined
          ? { uniqueTotalBytes: result.uniqueTotalBytes }
          : {}),
        ...(result.uniqueBytesPartial ? { uniqueBytesPartial: true } : {}),
        scannedDirs: result.scannedDirs,
        // Sparse field: absent means "nothing skipped" (or a pre-field plan).
        // Keeping zero implicit also keeps JS and Rust plans byte-identical -
        // the Rust engine cannot report skips yet.
        ...(result.skippedDirs > 0 ? { skippedDirs: result.skippedDirs } : {}),
        exact: result.exact,
        selectedCount: 0,
        riskCounts: countRiskTiers(candidates),
      },
      selectedCandidateIds: [],
      createdAt: new Date().toISOString(),
    },
    { ...options, ...(nestedGitHints ? { nestedGitHints } : {}) },
  );
}

/** Recompute candidate insights and selection after scan (JS and Rust engines). */
export async function applyPlanInsights(
  plan: ScanPlan,
  options?: PlanInsightsOptions,
): Promise<ScanPlan> {
  const enriched = enrichCandidates(plan.candidates);
  const trackedApplied = options?.skipGitTracked
    ? enriched
    : await blockGitTracked(enriched, options?.nestedGitHints);
  const candidates = await withProjectActivity(
    normalizeSelectionDefaults(trackedApplied),
    options?.signal,
    options?.skipProjectActivity === true,
  );
  const selectedCandidateIds = compileSelectedCandidateIds(candidates, plan.selectionPolicy);
  const riskCounts = countRiskTiers(candidates);

  return {
    ...plan,
    candidates,
    selectedCandidateIds,
    summary: {
      ...plan.summary,
      candidateCount: candidates.length,
      selectedCount: selectedCandidateIds.length,
      riskCounts,
    },
  };
}

function hasNativeProjectActivity(candidates: readonly ScanCandidate[]): boolean {
  return candidates.every(({ path, projectRoot, projectActiveMs }) => {
    // The supplied root will be queried by WorktreeIndex. Only a canonical
    // ancestor of the artifact can be a project, including on other drives.
    if (
      !projectRoot ||
      !isAbsolute(projectRoot) ||
      projectRoot.includes("\0") ||
      resolve(projectRoot) !== projectRoot
    )
      return false;
    const child = relative(projectRoot, dirname(path));
    if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`)) return false;
    return (
      projectActiveMs === undefined ||
      (Number.isSafeInteger(projectActiveMs) && projectActiveMs >= 0)
    );
  });
}

/**
 * Stamp each candidate with when its project was last worked on, and, for a
 * linked worktree, the repository it belongs to and whether its branch is
 * finished. Fields from an older plan are recomputed, never trusted.
 */
async function withProjectActivity(
  candidates: ScanCandidate[],
  signal?: AbortSignal,
  skipProjectActivity = false,
): Promise<ScanCandidate[]> {
  const worktrees = new WorktreeIndex(undefined, signal ? { signal } : {});
  const reuseNativeActivity = skipProjectActivity && hasNativeProjectActivity(candidates);
  let activity: Array<{ root: string; activeMs: number | undefined }>;
  if (reuseNativeActivity) {
    activity = candidates.map((candidate) => ({
      root: candidate.projectRoot!,
      activeMs: candidate.projectActiveMs,
    }));
  } else {
    const index = new ProjectActivityIndex(new Set(candidates.map((candidate) => candidate.path)));
    activity = candidates.map((candidate) => index.forArtifact(candidate.path));
  }
  const uniqueRoots = [...new Set(activity.map((entry) => entry.root))];
  const worktreeByRoot = new Map<string, WorktreeInfo | undefined>();
  await mapPool(
    uniqueRoots,
    8,
    async (root) => {
      try {
        worktreeByRoot.set(root, await worktrees.forProject(root));
      } catch {
        worktreeByRoot.set(root, undefined);
      }
    },
    () => signal?.aborted === true,
  );

  return candidates.map((candidate, idx) => {
    const { root, activeMs } = activity[idx]!;
    const {
      projectActiveMs: _stale,
      projectRoot: _staleRoot,
      worktreeOf: _staleOf,
      worktreeState: _staleState,
      ...rest
    } = candidate;
    const worktree = worktreeByRoot.get(root);
    return {
      ...rest,
      projectRoot: root,
      ...(activeMs === undefined ? {} : { projectActiveMs: Math.floor(activeMs) }),
      ...(worktree ? { worktreeOf: worktree.of } : {}),
      ...(worktree?.state ? { worktreeState: worktree.state } : {}),
    };
  });
}

/**
 * Keep the selection to projects nobody has touched for `minIdleMs`: the
 * kondo/npkill question "what is safe to clear because no one is using it".
 * Artifacts in active projects stay listed, just not selected. A project with
 * no readable activity is treated as active - unknown is never "idle".
 */
export function restrictSelectionToIdle(
  plan: ScanPlan,
  minIdleMs: number,
  now = Date.now(),
): ScanPlan {
  const byId = new Map(plan.candidates.map((candidate) => [candidate.id, candidate]));
  const selectedCandidateIds = plan.selectedCandidateIds.filter((id) => {
    const active = byId.get(id)?.projectActiveMs;
    return active !== undefined && now - active >= minIdleMs;
  });
  return {
    ...plan,
    selectedCandidateIds,
    summary: { ...plan.summary, selectedCount: selectedCandidateIds.length },
  };
}

/**
 * Anything git tracks is authored, not built: block it whatever its name,
 * including committed symlinks matching an artifact name.
 * When tracked status cannot be checked for a repository candidate, escalate it
 * to at least `dangerous` with `tracked-status-unknown` so it is never
 * pre-selected. Any directory candidate containing a `.git` entry becomes at
 * least `dangerous` with `contains-git-repository` and is never pre-selected.
 * Already-blocked rows are skipped because blocked is final.
 */
async function blockGitTracked(
  candidates: ScanCandidate[],
  nestedGitHints?: ReadonlyMap<string, NestedGitCheckStatus>,
): Promise<ScanCandidate[]> {
  const checkable = candidates.filter((candidate) => candidate.riskTier !== "blocked");
  const { tracked, unknown, containsGitRepo } = await gitTrackedPathsAsync(
    checkable.map((candidate) => candidate.path),
    nestedGitHints ? { nestedGitHints } : undefined,
  );
  if (tracked.size === 0 && unknown.size === 0 && containsGitRepo.size === 0) return candidates;
  const addReason = (reasons: string[], reason: string): string[] =>
    reasons.includes(reason) ? reasons : [...reasons, reason];
  return candidates.map((candidate) => {
    if (candidate.riskTier === "blocked") return candidate;
    const isTracked = tracked.has(candidate.path);
    const isUnknown = unknown.has(candidate.path);
    const hasNestedRepo = containsGitRepo.has(candidate.path);
    if (!isTracked && !isUnknown && !hasNestedRepo) return candidate;

    let reasons = candidate.reasons;
    if (isTracked) reasons = addReason(reasons, GIT_TRACKED_REASON);
    else if (isUnknown) reasons = addReason(reasons, TRACKED_STATUS_UNKNOWN_REASON);
    if (hasNestedRepo) reasons = addReason(reasons, CONTAINS_GIT_REPOSITORY_REASON);

    const riskTier = isTracked ? ("blocked" as const) : ("dangerous" as const);
    return {
      ...candidate,
      riskTier,
      reasons,
    };
  });
}

function normalizeSelectionDefaults(candidates: ScanCandidate[]): ScanCandidate[] {
  return candidates.map((candidate) => ({
    ...candidate,
    selectedByDefault:
      candidate.riskTier === "safe" &&
      !candidate.reasons.includes(WORKSPACE_STUB_REASON) &&
      !candidate.reasons.includes(SYMLINK_ALIAS_REASON),
  }));
}

export function compileSelectedCandidateIds(
  candidates: ScanCandidate[],
  selectionPolicy: SelectionPolicy,
): string[] {
  return candidates
    .filter((candidate) => shouldSelectCandidate(candidate, selectionPolicy))
    .map((candidate) => candidate.id);
}

export function toCandidate(entry: ScanEntry): ScanCandidate {
  const id = `cand_${hashString(`${entry.path}:${entry.name}`)}`;
  const kind = candidateKindFromName(entry.name);
  const { riskTier, reasons } = classifyEntry(entry);

  return {
    ...entry,
    id,
    kind,
    riskTier,
    reasons,
    selectedByDefault: riskTier === "safe",
  };
}

/**
 * Convert one discovered entry into a provisional candidate for
 * streaming scans (ids are deterministic, so sized re-upserts match).
 */
export function candidateFromEntry(entry: ScanEntry): ScanCandidate {
  // Cross-candidate aliases/stubs are resolved against the complete plan.
  // A single entry has no peer to compare; keep streaming free of path I/O.
  return toCandidate(entry);
}

export function resolveSelectedCandidates(plan: ScanPlan): ScanCandidate[] {
  const selectedIds = new Set(plan.selectedCandidateIds);
  const known = new Set(plan.candidates.map((candidate) => candidate.id));
  if (known.size !== plan.candidates.length || [...selectedIds].some((id) => !known.has(id))) {
    throw new GuardrailError("Plan has duplicate candidate IDs or unknown selected IDs");
  }
  return plan.candidates.filter((candidate) => selectedIds.has(candidate.id));
}

export function revalidateCandidates(
  candidates: ScanCandidate[],
  targetDir?: string,
  isCancelled?: () => boolean,
): {
  ready: ScanEntry[];
  failedPaths: PathFailure[];
} {
  const ready: ScanEntry[] = [];
  const failedPaths: PathFailure[] = [];

  // Resolve the target once: the lexical containment check alone is not enough,
  // because a directory inside the tree can be swapped for a symlink between
  // scan and apply - rm would then recurse through it outside the target.
  let realTarget: string | undefined;
  if (targetDir) {
    try {
      realTarget = realpathSync(targetDir);
    } catch {
      // Target itself is unreadable - every candidate will fail lstat anyway.
      realTarget = undefined;
    }
  }

  for (const candidate of candidates) {
    // Rust parity: a cancel during revalidation stops the walk - candidates
    // never reached stay unattempted instead of reporting phantom failures.
    if (isCancelled?.()) break;
    if (targetDir && !isPathWithinRoot(candidate.path, targetDir)) {
      failedPaths.push({
        path: candidate.path,
        code: "outside_target",
        error: "candidate path is outside the plan target directory",
      });
      continue;
    }

    // A plan file is untrusted input: the riskTier field is attacker-controlled,
    // so safety classifications are re-derived from the path here. The scanner
    // never emits the target root itself or anything inside VCS metadata, so a
    // plan that selects them was hand-made. Case-insensitive filesystems make
    // "/TMP/PROJ" the same directory as "/tmp/proj", so compare case-folded
    // where the platform does.
    if (targetDir && isSameResolvedPath(candidate.path, targetDir)) {
      failedPaths.push({
        path: candidate.path,
        code: "protected_path",
        error: "candidate path is the plan target directory itself",
      });
      continue;
    }
    // A path spelling normalize() would rewrite (or a trailing separator,
    // which makes lstat follow a leaf symlink) can never be a scanner
    // product - treat it as a failed entry, never as something to delete.
    // Runs after the semantic root checks so "is the target" still reports
    // protected_path; must run before the first leaf-resolving syscall.
    if (!hasCanonicalPathSpelling(candidate.path)) {
      failedPaths.push({
        path: candidate.path,
        code: "filesystem_error",
        error: "candidate path is not in canonical form",
      });
      continue;
    }
    if (pathHasProtectedVcsSegment(candidate.path)) {
      failedPaths.push({
        path: candidate.path,
        code: "protected_path",
        error: "candidate path is inside protected VCS metadata",
      });
      continue;
    }
    // A saved plan is input, not authority: an edited plan can claim any tier.
    if (isProtectedProjectName(basename(candidate.path))) {
      failedPaths.push({
        path: candidate.path,
        code: "protected_path",
        error: "candidate is a protected project file (manifest, lockfile, env or src)",
      });
      continue;
    }

    try {
      const stat = lstatSync(candidate.path, { bigint: true });
      const isSymlink = stat.isSymbolicLink();
      const entryType = isSymlink ? "symlink" : stat.isDirectory() ? "directory" : "file";

      if (isSymlink !== candidate.isSymlink) {
        failedPaths.push({
          path: candidate.path,
          code: "changed_symlink_state",
          error: "candidate type changed since plan creation",
        });
        continue;
      }

      if (entryType !== candidate.entryType) {
        failedPaths.push({
          path: candidate.path,
          code: "changed_entry_type",
          error: "candidate entry type changed since plan creation",
        });
        continue;
      }

      // Unlinking still follows ancestor directories. Validate the real parent
      // for every entry, including links, without following the leaf itself.
      if (realTarget) {
        const realParent = realpathSync(dirname(candidate.path));
        if (!isPathWithinRoot(realParent, realTarget) || pathHasProtectedVcsSegment(realParent)) {
          failedPaths.push({
            path: candidate.path,
            code: isPathWithinRoot(realParent, realTarget) ? "protected_path" : "outside_target",
            error: "candidate parent resolves outside the target or inside protected VCS metadata",
          });
          continue;
        }
      }

      // Symlink candidates are unlinked (the link removed, never followed), so
      // realpath containment is only meaningful for real entries - and only
      // when the target could be resolved above.
      if (!isSymlink && realTarget) {
        const realCandidate = realpathSync(candidate.path);
        // Canonical equality means the candidate IS the target root spelled
        // differently (case-variant, symlinked parent) - never deletable.
        if (isSameResolvedPath(realCandidate, realTarget)) {
          failedPaths.push({
            path: candidate.path,
            code: "protected_path",
            error: "candidate path resolves to the plan target directory itself",
          });
          continue;
        }
        if (!isPathWithinRoot(realCandidate, realTarget)) {
          failedPaths.push({
            path: candidate.path,
            code: "outside_target",
            error: "candidate resolves outside the plan target directory",
          });
          continue;
        }
        // A symlinked ancestor can place a lexical-clean path inside VCS
        // metadata (sub -> repo/.git): check the canonical path too.
        if (pathHasProtectedVcsSegment(realCandidate)) {
          failedPaths.push({
            path: candidate.path,
            code: "protected_path",
            error: "candidate resolves inside protected VCS metadata",
          });
          continue;
        }
      }

      if (!sameFilesystemIdentity(candidate.identity, identityFromStat(stat))) {
        failedPaths.push({
          path: candidate.path,
          code: "filesystem_error",
          error: "candidate identity is missing or changed since scan; scan again",
        });
        continue;
      }
      ready.push(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const error = err instanceof Error ? err.message : String(err);
      failedPaths.push({
        path: candidate.path,
        code:
          code === "ENOENT"
            ? "missing"
            : code === "EACCES" || code === "EPERM"
              ? "permission_denied"
              : "filesystem_error",
        error,
      });
    }
  }

  return { ready, failedPaths };
}

export function countRiskTiers(candidates: ScanCandidate[]): Record<RiskTier, number> {
  return candidates.reduce<Record<RiskTier, number>>(
    (counts, candidate) => {
      counts[candidate.riskTier] += 1;
      return counts;
    },
    {
      safe: 0,
      caution: 0,
      dangerous: 0,
      blocked: 0,
    },
  );
}

export { candidateKindFromName } from "@kitsunekode/sweep-protocol";

/**
 * Risk tier and reasons in one pass, so the context check (which may stat a
 * marker file) runs once per candidate. Rust parity: `classify` in
 * `sweep-engine`.
 */
export function classifyEntry(
  entry: ScanEntry,
  home?: string,
): { riskTier: RiskTier; reasons: string[] } {
  const reasons: string[] = [];
  const protectedVcs = pathHasProtectedVcsSegment(entry.path);
  if (protectedVcs) reasons.push("protected-vcs-path");
  const protectedProject = isProtectedProjectName(entry.name);
  if (protectedProject) reasons.push("protected-project-file");
  if (entry.isSymlink) reasons.push("symlink");
  const match = catalogMatchFor(entry.name);
  reasons.push(
    match === "default"
      ? "default-pattern"
      : match === "opt-in"
        ? "opt-in-pattern"
        : "custom-pattern",
  );

  let riskTier: RiskTier;
  if (protectedVcs || protectedProject) {
    riskTier = "blocked";
  } else if (entry.isSymlink) {
    riskTier = "caution";
  } else if (match !== "default") {
    // Only names a shipping-default pattern covers can earn the safe tier. Opt-in
    // catalog names (dist, build, out, coverage, ...) are dangerous for the same
    // reason they are opt-in - the name can hold authored files. Enabling a
    // pattern consents to scanning, never to pre-selection.
    riskTier = "dangerous";
  } else {
    // A default name is still only presumed safe in context: right entry type,
    // outside tool/system install trees, and with a project marker where the
    // name is an ordinary word.
    const contextReason = artifactContextReason(entry, home);
    if (contextReason) {
      reasons.push(contextReason);
      riskTier = "dangerous";
    } else {
      riskTier = "safe";
    }
  }
  if (isInsideCloudSyncDir(entry.path, home)) {
    reasons.push(CLOUD_SYNC_REASON);
  }
  return { riskTier, reasons };
}

export function inferRiskTier(entry: ScanEntry): RiskTier {
  return classifyEntry(entry).riskTier;
}

export function inferReasons(entry: ScanEntry): string[] {
  return classifyEntry(entry).reasons;
}

function shouldSelectCandidate(
  candidate: ScanCandidate,
  selectionPolicy: SelectionPolicy,
): boolean {
  if (candidate.riskTier === "blocked") return false;
  if (candidate.riskTier === "dangerous" && !selectionPolicy.includeDangerous) {
    return false;
  }

  switch (selectionPolicy.mode) {
    case "none":
      return false;
    case "safe":
      return candidate.riskTier === "safe";
    case "all":
      return true;
    case "default":
    default:
      return candidate.selectedByDefault;
  }
}

function hashString(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}
