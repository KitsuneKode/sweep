import APPLY_REPORT_SCHEMA_JSON from "../schemas/apply-report.schema.json";
import PROTOCOL_SHARED_SCHEMA_JSON from "../schemas/shared.schema.json";
import SCAN_EVENT_SCHEMA_JSON from "../schemas/scan-event.schema.json";
import SCAN_PLAN_SCHEMA_JSON from "../schemas/scan-plan.schema.json";
import SPACE_CACHE_SCHEMA_JSON from "../schemas/space-cache.schema.json";
import SPACE_EVENT_SCHEMA_JSON from "../schemas/space-event.schema.json";
import SPACE_REPORT_SCHEMA_JSON from "../schemas/space-report.schema.json";

export const PROTOCOL_VERSION = "1" as const;

const DAY_MS = 86_400_000;

/**
 * How long a project sits before sweep calls it idle.
 * The CLI `--idle` default, the projects view, the `i` key, and the scan
 * report all read this so "30 days" cannot mean three different things.
 */
export const IDLE_WINDOW_DAYS = 30;
export const IDLE_WINDOW_MS = IDLE_WINDOW_DAYS * DAY_MS;

/** Touched inside this window still reads as in use. */
export const RECENT_WINDOW_DAYS = 7;
export const RECENT_WINDOW_MS = RECENT_WINDOW_DAYS * DAY_MS;

/** Logical scan bounds, shared by discovery and metadata sizing. */
export interface ScanLimits {
  maxCandidates: number;
  maxDirectories: number;
  maxQueuedDirs: number;
  maxIdentities: number;
  maxPathBytes: number;
  maxRetainedBytes: number;
  /** Combined discovery charges and live sizing reservations. Not RSS. */
  maxCombinedBytes: number;
}

export const DEFAULT_SCAN_LIMITS: Readonly<ScanLimits> = Object.freeze({
  maxCandidates: 100_000,
  maxDirectories: 250_000,
  maxQueuedDirs: 32_768,
  maxIdentities: 500_000,
  maxPathBytes: 64 * 1024 * 1024,
  maxRetainedBytes: 128 * 1024 * 1024,
  maxCombinedBytes: 256 * 1024 * 1024,
});

export type ResourceProfile = "balanced" | "low-memory";
export const SCAN_RESOURCE_PROFILES: Readonly<Record<ResourceProfile, Readonly<ScanLimits>>> =
  Object.freeze({
    balanced: DEFAULT_SCAN_LIMITS,
    "low-memory": Object.freeze({
      maxCandidates: 5_000,
      maxDirectories: 50_000,
      maxQueuedDirs: 2_048,
      maxIdentities: 65_536,
      maxPathBytes: 8 * 1024 * 1024,
      maxRetainedBytes: 8 * 1024 * 1024,
      maxCombinedBytes: 16 * 1024 * 1024,
    }),
  });

export type RiskTier = "safe" | "caution" | "dangerous" | "blocked";
export type SelectionMode = "default" | "safe" | "all" | "none";
export type FailureReasonCode =
  | "missing"
  | "changed_symlink_state"
  | "changed_entry_type"
  | "outside_target"
  | "protected_path"
  | "permission_denied"
  | "busy"
  | "filesystem_error";

export type CandidateKind =
  | "node_modules"
  | "dist"
  | "build"
  | "out"
  | ".next"
  | ".nuxt"
  | ".svelte-kit"
  | ".turbo"
  | ".vite"
  | ".parcel-cache"
  | "target"
  | "coverage"
  | ".nyc_output"
  | "tsbuildinfo"
  | "custom";

export interface SweepConfig {
  patterns: string[];
  /** Patterns removed from the merged default + custom set (project/global/CLI). */
  disabledPatterns?: string[];
  ignore: string[];
  /** Optional deletion-byte ceiling in GiB. null means no byte cap; zero is a zero cap. */
  maxSizeGB: number | null;
  depth: number;
}

export { candidateKindFromName, KNOWN_ARTIFACT_NAMES } from "./candidate.js";
export { sanitizeTerminalText, sanitizeMultilineTerminalText } from "./text.js";

/** Exact decimal identifiers; JSON numbers would lose large inode precision. */
export interface FilesystemIdentity {
  platform: "unix" | "windows";
  device: string;
  inode: string;
}

export interface ScanEntry {
  /** Captured at discovery. Missing identities cannot authorize an apply. */
  identity?: FilesystemIdentity | undefined;
  path: string;
  name: string;
  estimatedBytes: number;
  /**
   * Bytes belonging to inodes exclusive to this candidate (deduped by dev+ino,
   * bounded). Excludes files hardlinked to external stores (pnpm/Bun) or other
   * candidates. Absent on older plans or before sizing finishes.
   */
  uniqueBytes?: number;
  /**
   * `false` when sizing hit unreadable inodes — `estimatedBytes` is then a
   * partial lower bound, not the subtree's real size. Absent on plans from
   * producers that predate the field (treated as complete). Found events in a
   * stream report `false` until their update lands.
   */
  bytesKnown?: boolean;
  /**
   * Last-modified time of the artifact itself (epoch ms), from a single
   * `lstat` on the matched path. It is the directory's own mtime, so it moves
   * when direct children are added or removed (an install, a rebuild) and
   * answers "when did this last change". Absent when the stat failed or the
   * plan came from an engine that predates the field.
   */
  modifiedMs?: number;
  isSymlink: boolean;
  entryType: "file" | "directory" | "symlink";
}

export interface ScanResult {
  targetIdentity?: FilesystemIdentity | undefined;
  entries: ScanEntry[];
  estimatedTotalBytes: number;
  /**
   * Scan-wide unique-inode bytes across all entries, deduped by `(dev, ino)`
   * with bounded tracking (excludes inodes with links outside scanned candidates,
   * such as pnpm/Bun global stores).
   */
  uniqueTotalBytes?: number;
  /**
   * `true` when bounded hardlink tracking hit its cap or a candidate with
   * shared hardlinks could not be fully sized, so `uniqueTotalBytes` is a
   * partial count. Omitted when hardlink tracking completed within bounds.
   */
  uniqueBytesPartial?: boolean;
  scannedDirs: number;
  /** Directories the walker could not read or had already visited via another path. */
  skippedDirs: number;
  exact: boolean;
}

export interface PathFailure {
  path: string;
  code: FailureReasonCode;
  error: string;
}

export interface TrashMove {
  path: string;
  destination: string;
}

export interface CleanResult {
  trashMoves?: TrashMove[];
  deleted: ScanEntry[];
  failedPaths: PathFailure[];
  totalBytesFreed: number;
  durationMs: number;
}

export type EngineBackend = "auto" | "js" | "rust";

export interface CliOptions {
  dryRun: boolean;
  yes: boolean;
  forceLarge: boolean;
  pattern: string[];
  disabledPattern: string[];
  ignore: string[];
  includeDangerous: boolean;
  select: SelectionMode;
  /** `sweep ui --view`: the screen the session opens on. */
  view?: "projects" | "full" | "space";
  /** `sweep ui --theme` or SWEEP_THEME: auto follows the terminal's background. */
  theme?: "auto" | "dark" | "light";
  /** --idle: only select artifacts in projects idle at least this long (ms). */
  idle?: number;
  /** Absent unless the user passed --depth - config layers stay reachable. */
  depth?: number;
  /** Per-run deletion ceiling in GiB; none explicitly disables a configured cap. */
  maxSizeGb?: number | "none";
  config?: string;
  color: boolean;
  engine: EngineBackend;
  /** Dev flag: fresh engine probe + page-cache drop attempt before scanning. */
  cold?: boolean;
  resourceProfile?: "balanced" | "low-memory";
  quiet?: boolean;
  verbose?: boolean;
  json?: boolean;
  /** Move candidates to .sweep-trash-<ts>/ under the target instead of deleting. */
  trash?: boolean;
  /**
   * Consent for an unattended (`--yes`) run to remove dangerous-tier items.
   * Without it a `--yes` run refuses rather than deleting them silently.
   */
  allowDangerous?: boolean;
}

export interface ScanCandidate extends ScanEntry {
  id: string;
  kind: CandidateKind;
  riskTier: RiskTier;
  reasons: string[];
  selectedByDefault: boolean;
  /**
   * When a person last worked on the project that owns this artifact (epoch
   * ms): git index and HEAD reflog, plus the project root's own entries,
   * never build output. Unlike `modifiedMs`, a rebuild does not refresh it,
   * so it answers "is anyone still using this?". Absent when no signal could
   * be read or the plan predates the field.
   */
  projectActiveMs?: number;
  /**
   * The project this artifact belongs to: the git work tree when there is one,
   * else the nearest folder with a manifest. Groups artifacts the way a person
   * thinks of them (one monorepo, not forty packages). Absent on older plans.
   */
  projectRoot?: string;
  /**
   * When `projectRoot` is a linked git worktree: the main work tree (or bare
   * repository) it belongs to. Absent for ordinary checkouts and older plans.
   */
  worktreeOf?: string;
  /**
   * Worktree branch status: `merged` (clean worktree with commits proven
   * merged into a verified default branch), or `upstream_gone` (its remote
   * tracking branch is missing — never treated as finished). A triage hint,
   * never a safety boundary; absent when the branch is open, dirty, or its
   * state could not be read.
   */
  worktreeState?: WorktreeState;
}

export const WORKTREE_STATES = ["merged", "upstream_gone"] as const;
export type WorktreeState = (typeof WORKTREE_STATES)[number];

export interface SelectionPolicy {
  mode: SelectionMode;
  includeDangerous: boolean;
}

export const DEFAULT_SELECTION_POLICY: SelectionPolicy = {
  mode: "default",
  includeDangerous: false,
};

export const FAILURE_REASON_CODES = [
  "missing",
  "changed_symlink_state",
  "changed_entry_type",
  "outside_target",
  "protected_path",
  "permission_denied",
  "busy",
  "filesystem_error",
] as const;

export const SCAN_PLAN_SCHEMA = SCAN_PLAN_SCHEMA_JSON;
export const APPLY_REPORT_SCHEMA = APPLY_REPORT_SCHEMA_JSON;
export const PROTOCOL_SHARED_SCHEMA = PROTOCOL_SHARED_SCHEMA_JSON;
export const SCAN_EVENT_SCHEMA = SCAN_EVENT_SCHEMA_JSON;
export const SPACE_CACHE_SCHEMA = SPACE_CACHE_SCHEMA_JSON;
export const SPACE_EVENT_SCHEMA = SPACE_EVENT_SCHEMA_JSON;
export const SPACE_REPORT_SCHEMA = SPACE_REPORT_SCHEMA_JSON;

export const SCAN_EVENT_TYPES = [
  "scan_started",
  "candidate_found",
  "candidate_updated",
  "candidates_found",
  "candidates_updated",
  "scan_progress",
  "warning",
  "scan_completed",
] as const;

export type ScanEventType = (typeof SCAN_EVENT_TYPES)[number];

export interface ScanStartedEvent {
  type: "scan_started";
  targetDir: string;
  targetIdentity?: FilesystemIdentity | undefined;
}

export interface CandidateFoundEvent {
  type: "candidate_found";
  candidate: ScanCandidate;
}

export interface CandidateUpdatedEvent {
  type: "candidate_updated";
  candidate: ScanCandidate;
}

/**
 * Batched forms - the Rust emitter accumulates candidates and flushes on a
 * ~16ms cadence so a busy scan costs a few dozen wire lines instead of one
 * per candidate. Ordering per candidate is preserved: found always precedes
 * its own update on the wire.
 */
export interface CandidatesFoundEvent {
  type: "candidates_found";
  candidates: ScanCandidate[];
}

export interface CandidatesUpdatedEvent {
  type: "candidates_updated";
  candidates: ScanCandidate[];
}

export interface ScanProgressEvent {
  type: "scan_progress";
  scannedDirs: number;
  found: number;
  /** Unreadable / deduped directories - absent on older producers. */
  skippedDirs?: number;
  /**
   * Candidates whose size has resolved - powers honest sizing progress while
   * discovery is still running. Absent on older producers.
   */
  sizedCount?: number;
  /**
   * Directory being walked, relative to the target - powers "scanning x/"
   * lines in progress surfaces. Absent on older producers.
   */
  currentDir?: string;
}

export interface WarningEvent {
  type: "warning";
  message: string;
  candidateId?: string;
}

export interface ScanCompletedEvent {
  type: "scan_completed";
  summary: {
    candidateCount: number;
    estimatedTotalBytes: number;
    /** Scan-wide unique-inode bytes deduped by dev+ino (bounded) - absent on older producers. */
    uniqueTotalBytes?: number;
    /** `true` when bounded hardlink tracking hit its cap or was partial. */
    uniqueBytesPartial?: boolean;
    scannedDirs: number;
    /** Unreadable / deduped directories - absent on older producers. */
    skippedDirs?: number;
    /** True when byte estimates are exact - absent on older producers. */
    exact?: boolean;
    /**
     * Wall-clock scan time in milliseconds - absent on older producers and on
     * non-streaming paths that don't time the walk.
     */
    elapsedMs?: number;
  };
}

export type ScanEvent =
  | ScanStartedEvent
  | CandidateFoundEvent
  | CandidateUpdatedEvent
  | CandidatesFoundEvent
  | CandidatesUpdatedEvent
  | ScanProgressEvent
  | WarningEvent
  | ScanCompletedEvent;

export interface StatusKindSummary {
  kind: string;
  bytes: number;
  count: number;
}

export interface StatusProject {
  name: string;
  path: string;
  bytes: number;
  idleDays: number;
  /** Exact elapsed time since the project's last proven activity, in milliseconds. */
  idleMs: number;
  /** Main repository path when this project is a linked git worktree. */
  worktreeOf?: string;
  /** Linked worktree status (`merged` or `upstream_gone`). */
  worktreeState?: WorktreeState;
}

/**
 * What a scan comes to, without the candidates: the answer a status line, a
 * widget or a script wants. `sweep status --json` emits it.
 */
export interface StatusSummary {
  protocolVersion: typeof PROTOCOL_VERSION;
  targetDir: string;
  createdAt: string;
  scannedDirs: number;
  /** Unreadable or skipped directories during the scan; 0 when no dirs were skipped. */
  skippedDirs: number;
  /** True when any counted reclaimable candidate had partial/unknown bytes (`bytesKnown === false`). */
  bytesPartial: boolean;
  /** Count of counted reclaimable candidates whose size was partial (`bytesKnown === false`). */
  partialByteCount: number;
  /** True when no directories were skipped and every reclaimable candidate was fully sized. */
  complete: boolean;
  /** Safe and caution bytes: what removal could give back. Never counts dangerous or blocked. */
  reclaimableBytes: number;
  /**
   * Estimated freed bytes accounting for shared hardlinks (pnpm/Bun stores),
   * bounded by dev+ino tracking. Absent when candidate unique sizes are unavailable.
   */
  uniqueReclaimableBytes?: number;
  /**
   * `true` when bounded hardlink tracking hit its cap or was incomplete;
   * surfaces should show apparent bytes with a qualifier instead of a smaller total.
   */
  uniqueBytesPartial?: boolean;
  safeBytes: number;
  cautionBytes: number;
  /** Dangerous and blocked items: found, never offered as space to free. */
  protectedCount: number;
  /** Apparent bytes of dangerous and blocked items; never added to `reclaimableBytes`. */
  protectedBytes: number;
  /**
   * Projects untouched for at least `windowMs`, by their removable bytes. A project
   * whose last activity could not be proven is not idle: unknown is not idle.
   * Clean, proven-merged worktrees already listed under `finishedWorktrees` are
   * excluded so totals are never double-counted.
   */
  idle: {
    days: number;
    /** Exact idle threshold in milliseconds (e.g. `43_200_000` for `--idle 12h`). */
    windowMs: number;
    /** Human-readable threshold label (e.g. `"30+ days"`, `"12+ hours"`). */
    windowLabel: string;
    projects: number;
    bytes: number;
    /** What the idle bytes are made of, largest first; sums to `bytes` unless the list was cut. */
    kinds: StatusKindSummary[];
  };
  /**
   * Clean linked git worktrees whose commits are proven merged into a verified
   * default branch and quiet for at least 24 hours (D5 parity with Projects view).
   * Never includes `upstream_gone` worktrees.
   */
  finishedWorktrees: {
    projects: number;
    bytes: number;
    kinds: StatusKindSummary[];
    items: StatusProject[];
  };
  /**
   * Linked git worktrees whose remote tracking branch is missing (`upstream_gone`).
   * Never treated as finished; surfaced so users and scripts can check git first.
   */
  branchMissingWorktrees: {
    projects: number;
    bytes: number;
  };
  /** Removable bytes by kind, largest first (node_modules, target, .next...). */
  kinds: StatusKindSummary[];
  /** The idle projects holding the most, largest first. */
  projects: StatusProject[];
}

export const SPACE_CATEGORY_IDS = [
  "apps",
  "developer",
  "photos",
  "videos",
  "music",
  "documents",
  "downloads",
  "system_data",
  "caches",
  "trash",
  "other",
] as const;
export type SpaceCategoryId = (typeof SPACE_CATEGORY_IDS)[number];

/** Compiled display names for the fixed eleven Space categories. */
export const SPACE_CATEGORY_LABELS: Readonly<Record<SpaceCategoryId, string>> = Object.freeze({
  apps: "Apps",
  developer: "Developer",
  photos: "Photos",
  videos: "Videos",
  music: "Music",
  documents: "Documents",
  downloads: "Downloads",
  system_data: "System data",
  caches: "Caches",
  trash: "Trash",
  other: "Other",
});

export type SpaceScope = "home" | "volume" | "path";
export type SpaceMetric = "allocated" | "apparent";
export type SpaceIncompleteReason =
  | "permission_denied"
  | "tcc_or_permission"
  | "hardlink_dedup_cap"
  | "cycle_cap"
  | "queue_cap"
  | "unreadable_entries"
  | "no_recall_policy_unavailable"
  | "cancelled";
export type SpaceScopeExclusion =
  | "cloud_placeholders_excluded"
  | "other_volumes_excluded"
  | "outside_home_scope_excluded"
  | "wsl_windows_drives_excluded"
  | "snapshot_trees_excluded"
  | "virtual_or_autofs_excluded"
  | "privacy_containers_excluded";
export type SpaceAccountingCaveat =
  | "clone_or_compression_overlap"
  | "allocated_unavailable"
  | "placeholder_allocation_unknown"
  | "cow_unproved_domain"
  | "non_local_filesystem";

/** One read-only storage bucket. Byte fields are omitted rather than fabricated when unknown. */
export interface SpaceCategory {
  id: SpaceCategoryId;
  label: string;
  allocatedBytes?: number;
  apparentBytes?: number;
  fileCount: number;
  nameCount: number;
  bytesKnown: boolean;
  unknownReason?:
    | "tcc_or_permission"
    | "hardlink_dedup_cap"
    | "incomparable_domain"
    | "invalid_residual"
    | "placeholder_allocation_unknown"
    | "not_applicable_for_scope";
  /** This initial read-only contract exposes no actionable category. */
  actionability: "info_only";
  insight: string;
  subgroups: [];
}

export interface SpaceVolume {
  mountPoint: string;
  fsType?: string;
  totalBytes?: number;
  usedBytes?: number;
  availableBytes?: number;
  estimatedPurgeableBytes?: number;
  snapshotCount?: number;
  bytesBasis: "statvfs" | "GetDiskFreeSpaceEx" | "unavailable";
  accountingDomainComparable: boolean;
}

export interface SpaceCoverage {
  scannedDirs: number;
  scannedFiles: number;
  scannedNames: number;
  skippedDirs: number;
  skippedFiles: number;
  permissionDeniedDirs: number;
  crossDeviceSkippedDirs: number;
  hardlinkDedupedInodes: number;
  hardlinkDedupCapHit: boolean;
  cycleCapHit: boolean;
  complete: boolean;
  incompleteReasons: SpaceIncompleteReason[];
  scopeExclusions: SpaceScopeExclusion[];
  accountingCaveats: SpaceAccountingCaveat[];
}

/**
 * Read-only "where your space goes" report. It intentionally has no selected
 * candidate IDs, no plan handoff, and no executable action representation.
 */
export interface SpaceReport {
  protocolVersion: typeof PROTOCOL_VERSION;
  reportVersion: "1";
  readOnly: true;
  scope: SpaceScope;
  targetDir: string;
  redacted: boolean;
  createdAt: string;
  elapsedMs: number;
  engine: "js" | "rust";
  metric: SpaceMetric;
  cached: boolean;
  cacheAgeMs?: number;
  volume?: SpaceVolume;
  coverage: SpaceCoverage;
  categories: SpaceCategory[];
  /** Always empty in the read-only implementation; deletion authority is not represented here. */
  actions: [];
}

/** Aggregate category counters safe for progress events and path-free cache snapshots. */
export interface SpaceCategoryProgress {
  id: SpaceCategoryId;
  allocatedBytes?: number;
  apparentBytes?: number;
  fileCount: number;
  nameCount: number;
  bytesKnown: boolean;
  unknownReason?: SpaceCategory["unknownReason"];
}

/** NDJSON lifecycle events for a read-only space scan. */
export type SpaceEvent =
  | {
      type: "space_started";
      targetDir: string;
      scope: SpaceScope;
      redacted: boolean;
      volume?: SpaceVolume;
    }
  | {
      type: "space_progress";
      scannedDirs: number;
      scannedFiles: number;
      skippedDirs: number;
      currentDir?: string;
      categories: SpaceCategoryProgress[];
    }
  | {
      type: "space_warning";
      code: string;
      detail?: string;
    }
  | {
      type: "space_completed";
      report: SpaceReport;
    };

/** Aggregate-only L4 cache snapshot. It intentionally contains no paths, mount labels, project names, or free text. */
export interface SpaceCacheSnapshot {
  protocolVersion: typeof PROTOCOL_VERSION;
  cacheVersion: "1";
  key: string;
  createdAt: string;
  scope: SpaceScope;
  engine: "js" | "rust";
  metric: SpaceMetric;
  volume?: Omit<SpaceVolume, "mountPoint" | "fsType">;
  coverage: SpaceCoverage;
  categories: SpaceCategoryProgress[];
}

export interface ScanPlan {
  protocolVersion: typeof PROTOCOL_VERSION;
  targetDir: string;
  /** Captured before traversal, never refreshed when loading a saved plan. */
  targetIdentity?: FilesystemIdentity | undefined;
  selectionPolicy: SelectionPolicy;
  candidates: ScanCandidate[];
  summary: {
    candidateCount: number;
    estimatedTotalBytes: number;
    /**
     * Plan-wide unique-inode bytes across all candidates, deduped by `(dev, ino)`
     * with bounded tracking. Excludes hardlinked store files whose links remain
     * outside the scanned candidates. Absent on older plans.
     */
    uniqueTotalBytes?: number;
    /**
     * `true` when bounded hardlink tracking hit its cap or a candidate with
     * shared hardlinks could not be fully sized. Omitted when complete.
     */
    uniqueBytesPartial?: boolean;
    scannedDirs: number;
    /** Unreadable / deduped directories - absent on plans written before v1.x. */
    skippedDirs?: number;
    exact: boolean;
    selectedCount: number;
    riskCounts: Record<RiskTier, number>;
  };
  selectedCandidateIds: string[];
  createdAt: string;
}

export interface ApplyOutcome {
  candidateId: string;
  status: "deleted" | "failed" | "covered" | "unattempted";
  coveredBy?: string;
}

/** Live feedback counts completed removals, not files inside an active directory. */
export interface ApplyProgress {
  stage: "preparing" | "applying" | "stopping";
  selectedCount: number;
  deletedCount: number;
  estimatedBytesFreed: number;
  elapsedMs: number;
  activePath?: string;
  preparationPhase?: "validating" | "sizing";
  preparedCount?: number;
  preparingCount?: number;
  /** Successful unlink/rmdir operations inside the active artifact, when the
   * backend supports them. Includes directories/symlinks; not a byte estimate. */
  removedEntries?: number;
}

export interface ApplyReport {
  trashMoves?: TrashMove[];
  protocolVersion: typeof PROTOCOL_VERSION;
  targetDir: string;
  selectedCandidateIds: string[];
  deletedCount: number;
  failedCount: number;
  totalBytesFreed: number;
  failedPaths: PathFailure[];
  /** Actual operations and covered/unattempted selections. Absent on legacy engines. */
  outcomes?: ApplyOutcome[];
  interrupted?: boolean;
}
