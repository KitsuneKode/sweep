import { createHash } from "node:crypto";
import type { ScanPlan } from "@kitsunekode/sweep-protocol";
import { planForCandidateIds, type SweepUiState } from "./state.js";

export interface ReviewedApplyContext {
  /** Live-scan generation whose committed rows are being reviewed. */
  scanGeneration: number;
  /** Backend the scan used and the in-session apply channel will use. */
  engine: "js" | "rust";
  applyPolicy?: { maxSizeGB: number | null; forceLarge: boolean } | undefined;
  dryRun: boolean;
  trash: boolean;
  overrideSizeLimit: boolean;
}

export interface ReviewedApplyBinding {
  /** Immutable-by-contract clone passed to the engine. */
  plan: ScanPlan;
  /** Hash of the scan, queue, target, policy, candidate and backend inputs. */
  fingerprint: string;
  /** Hash of `plan` itself so later mutation cannot redirect consent. */
  planFingerprint: string;
  scanGeneration: number;
  engine: "js" | "rust";
  dryRun: boolean;
  trash: boolean;
  overrideSizeLimit: boolean;
  /** Protected blocked rows present in the reviewed scan epoch. */
  blockedCount: number;
}

function stable(value: unknown): unknown {
  if (value === undefined) return { $undefined: true };
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stable);
  if (value instanceof Set)
    return [...value]
      .map(stable)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const object = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(object)
      .sort()
      .map((key) => [key, stable(object[key])]),
  );
}

function hash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
}

function inputFingerprint(
  state: SweepUiState,
  context: Pick<ReviewedApplyContext, "scanGeneration" | "engine" | "applyPolicy" | "dryRun">,
): string {
  return hash({
    version: 1,
    // The ScanPlan object itself is caller-owned and deliberately outside
    // this live fingerprint. The reviewed clone carries its policy/provenance
    // and is protected by planFingerprint; state below is UI-owned.
    targetDir: state.targetDir,
    targetIdentity: state.targetIdentity ?? null,
    candidates: state.candidates,
    selectedIds: [...state.selectedIds].sort(),
    selectionTouched: [...state.selectionTouched].sort(),
    queueCleared: state.queueCleared,
    scanning: state.scanning,
    scanIncomplete: state.scanIncomplete,
    scanSizedCount: state.scanSizedCount,
    scannedDirs: state.scannedDirs,
    skippedDirs: state.skippedDirs,
    uniqueBytesPartial: state.uniqueBytesPartial,
    filter: state.filter,
    scopeFilter: state.scopeFilter,
    riskFilter: state.riskFilter,
    catalogPatterns: state.catalogPatterns,
    disabledPatterns: [...state.disabledPatterns].sort(),
    extraPatterns: state.extraPatterns,
    patternsDirty: state.patternsDirty,
    scanGeneration: context.scanGeneration,
    engine: context.engine,
    applyPolicy: context.applyPolicy ?? null,
    dryRun: context.dryRun,
  });
}

/** Own exactly the reviewed selection, including nested identity/policy data.
 * Browsing context and later caller mutations cannot widen this confirmation. */
export function captureReviewedApply(
  plan: ScanPlan,
  state: SweepUiState,
  ids: ReadonlySet<string> | readonly string[],
): ScanPlan {
  const requested = Array.from(ids);
  if (new Set(requested).size !== requested.length)
    throw new Error("Selection changed before review; review the queue again");
  const reviewed = planForCandidateIds(plan, state, requested);
  const selected = new Set(reviewed.selectedCandidateIds);
  if (selected.size !== requested.length)
    throw new Error("Selection changed before review; review the queue again");
  const candidates = reviewed.candidates.filter((candidate) => selected.has(candidate.id));
  const riskCounts = { safe: 0, caution: 0, dangerous: 0, blocked: 0 };
  let bytes = 0;
  for (const candidate of candidates) {
    riskCounts[candidate.riskTier]++;
    bytes += candidate.estimatedBytes;
  }
  return structuredClone({
    ...reviewed,
    candidates,
    summary: {
      ...reviewed.summary,
      candidateCount: candidates.length,
      selectedCount: selected.size,
      estimatedTotalBytes: bytes,
      riskCounts,
    },
  });
}

/** Capture one immutable apply request together with the review epoch that
 * authorizes it. Mode is stored separately because `t`/`f` inside the visible
 * dialog are explicit amendments to that review; any outside state change still
 * invalidates the base fingerprint. */
export function captureReviewedApplyBinding(
  plan: ScanPlan,
  state: SweepUiState,
  ids: ReadonlySet<string> | readonly string[],
  context: ReviewedApplyContext,
): ReviewedApplyBinding {
  const reviewed = captureReviewedApply(plan, state, ids);
  return {
    plan: reviewed,
    fingerprint: inputFingerprint(state, context),
    planFingerprint: hash(reviewed),
    scanGeneration: context.scanGeneration,
    engine: context.engine,
    dryRun: context.dryRun,
    trash: context.trash,
    overrideSizeLimit: context.overrideSizeLimit,
    blockedCount: state.candidates.filter((candidate) => candidate.riskTier === "blocked").length,
  };
}

/** Validate that the live browser state is still the exact reviewed epoch.
 * Any rescan, queue edit, filter/scope/risk change, config mutation, target
 * move, candidate edit, backend flip or generation change revokes consent. */
export function validateReviewedApplyBinding(
  binding: ReviewedApplyBinding,
  state: SweepUiState,
  context: ReviewedApplyContext,
): string | undefined {
  if (binding.planFingerprint !== hash(binding.plan))
    return "the reviewed apply request changed; nothing was removed";
  if (binding.fingerprint !== inputFingerprint(state, context))
    return "the scan, queue, target, or review context changed; review the queue again";
  if (binding.scanGeneration !== context.scanGeneration || binding.engine !== context.engine)
    return "the reviewed scan backend changed; review the queue again";
  if (
    binding.dryRun !== context.dryRun ||
    binding.trash !== context.trash ||
    binding.overrideSizeLimit !== context.overrideSizeLimit
  )
    return "the reviewed apply mode changed; review the queue again";
  if (state.scanning || state.scanIncomplete)
    return "scan incomplete: rescan successfully before applying";
  return undefined;
}

/** Apply an explicit mode amendment made inside the visible confirmation. */
export function amendReviewedApplyMode(
  binding: ReviewedApplyBinding,
  mode: Pick<ReviewedApplyContext, "trash" | "overrideSizeLimit">,
): ReviewedApplyBinding {
  return { ...binding, ...mode };
}
