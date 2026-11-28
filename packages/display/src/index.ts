import pc from "picocolors";
import type { ScanCandidate, ScanPlan, StatusSummary } from "@kitsunekode/sweep-protocol";
import { sanitizeMultilineTerminalText, sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import { formatBytes, formatScanElapsed } from "./bytes.js";
import { groupCandidatesByKind } from "./grouping.js";
import { formatRiskBadge } from "./risk.js";
import { printScanReport } from "./report.js";

export interface PrintGroupedScanPlanOptions {
  verbose?: boolean;
  /** Wall-clock scan time - printed in the header when provided. */
  elapsedMs?: number;
  /** Backend that produced the plan - printed in the header when provided. */
  engine?: string;
  /** The run's --idle window, for the report's headline. */
  idleMs?: number;
}

const WORKSPACE_STUB_REASON = "workspace-stub";
const SYMLINK_ALIAS_REASON = "symlink-alias";
const CLOUD_SYNC_REASON = "cloud-sync";

export { formatBytes, formatScanElapsed } from "./bytes.js";
export { createSpinner, type Spinner } from "./spinner.js";
export {
  displayPath,
  formatScanReport,
  printScanReport,
  truncateMiddle,
  type ScanReportOptions,
} from "./report.js";
export { formatRiskBadge, riskBadgeLabel, type RiskBadgeLabel } from "./risk.js";
export {
  groupCandidatesByKind,
  groupScanEntries,
  type CandidateGroup,
  type ScanResultGroup,
} from "./grouping.js";
export {
  clearDeletionProgress,
  formatDeletionProgress,
  formatDeletionStatus,
  printDeletionProgress,
} from "./deletion.js";
export {
  createProgressiveScanRenderer,
  type ProgressiveScanRenderer,
  type ProgressiveScanSummary,
} from "./progressive.js";
export { sanitizeTerminalText, sanitizeMultilineTerminalText } from "@kitsunekode/sweep-protocol";

// ─── Layout primitives ────────────────────────────────────────────────────────
//
// The terminal is the viewport. Treat it like a fixed-width typeset page: a
// brand color for identity, dim gray for metadata, semantic color only for
// risk. Columns align so the eye can scan name → path → size → risk without
// re-reading each line.

const RULE = "─";
const NAME_COL = 28;

function isTTY(): boolean {
  return process.stdout.isTTY === true;
}

function padEnd(str: string, len: number): string {
  return str.length >= len ? str : str + " ".repeat(len - str.length);
}

function rule(width = 64): string {
  return pc.dim(RULE.repeat(Math.min(width, 64)));
}

function countSelected(candidates: ScanCandidate[], selectedIds: Set<string>): number {
  return candidates.filter((candidate) => selectedIds.has(candidate.id)).length;
}

function sumBytes(candidates: ScanCandidate[], selectedIds: Set<string>): number {
  return candidates
    .filter((candidate) => selectedIds.has(candidate.id))
    .reduce((sum, candidate) => sum + candidate.estimatedBytes, 0);
}

// ─── Output sections ──────────────────────────────────────────────────────────

export function printBanner(): void {
  if (!isTTY()) return;
  console.log(`\n ${pc.bold(pc.cyan("sweep"))} ${pc.dim("·")} ${pc.dim("artifact cleanup")}\n`);
}

export function printGroupedScanPlan(
  plan: ScanPlan,
  targetDir: string,
  options: PrintGroupedScanPlanOptions = {},
): void {
  if (isTTY()) {
    printScanReport(plan, targetDir, options);
    return;
  }
  const verbose = options.verbose ?? false;
  const selectedIds = new Set(plan.selectedCandidateIds);

  const skipped =
    plan.summary.skippedDirs && plan.summary.skippedDirs > 0
      ? ` (${plan.summary.skippedDirs} skipped)`
      : "";
  // Paths come off disk - escape control characters before they reach the
  // terminal or a hostile directory name becomes an ANSI injection vector.
  const shownTarget = sanitizeTerminalText(targetDir);
  const elapsed =
    options.elapsedMs !== undefined ? ` · ${formatScanElapsed(options.elapsedMs)}` : "";
  const engine = options.engine ? ` · ${options.engine}` : "";
  const header = `Scanned ${plan.summary.scannedDirs} dirs${skipped} in ${shownTarget}${elapsed}${engine}`;
  if (isTTY()) {
    console.log(pc.dim(header));
    console.log(rule());
  } else {
    console.log(`sweep: ${header.charAt(0).toLowerCase()}${header.slice(1)}`);
  }

  if (plan.candidates.length === 0) {
    console.log();
    console.log(`  ${pc.green("✓")} ${pc.bold("Nothing to clean.")}`);
    console.log();
    return;
  }

  const hiddenStubs = verbose
    ? []
    : plan.candidates.filter((candidate) => isWorkspaceStub(candidate));
  const visibleCandidates = verbose
    ? plan.candidates
    : plan.candidates.filter((candidate) => !isWorkspaceStub(candidate));

  printGroupedCandidates(
    groupCandidatesByKind(visibleCandidates),
    plan.summary.exact,
    selectedIds,
    verbose,
  );

  printScanTotals(plan, selectedIds, hiddenStubs.length, verbose);
}

function isWorkspaceStub(candidate: ScanCandidate): boolean {
  return candidate.reasons.includes(WORKSPACE_STUB_REASON);
}

function candidateRail(selected: boolean, candidate: ScanCandidate): string {
  if (selected) return pc.green("●");
  if (isWorkspaceStub(candidate)) return pc.dim("↳");
  if (candidate.riskTier === "caution") return pc.yellow("○");
  if (candidate.riskTier === "dangerous" || candidate.riskTier === "blocked") return pc.red("◌");
  return pc.dim("·");
}

function insightBadge(candidate: ScanCandidate): string {
  const parts: string[] = [];
  if (candidate.reasons.includes(WORKSPACE_STUB_REASON)) parts.push("workspace stub");
  else if (candidate.reasons.includes(SYMLINK_ALIAS_REASON)) parts.push("symlink alias");
  else if (candidate.isSymlink) parts.push("symlink");
  if (candidate.reasons.includes(CLOUD_SYNC_REASON)) parts.push("cloud-synced");
  return parts.length > 0 ? pc.dim(` ${parts.join(" · ")}`) : "";
}

function printScanTotals(
  plan: ScanPlan,
  selectedIds: Set<string>,
  hiddenStubCount: number,
  verbose: boolean,
): void {
  const exact = plan.summary.exact;
  const sizePrefix = exact ? "" : "~";
  const totalLabel = exact ? "measured" : "estimated";
  const selectedBytes = sumBytes(plan.candidates, selectedIds);

  if (isTTY()) {
    console.log(rule());
    console.log(
      `  ${pc.bold(plan.selectedCandidateIds.length.toString())} selected` +
        pc.dim("  /  ") +
        `${pc.bold(plan.candidates.length.toString())} found` +
        pc.dim("  /  ") +
        `${pc.yellow(`${sizePrefix}${formatBytes(selectedBytes)}`)} ${totalLabel} selected size`,
    );

    if (hiddenStubCount > 0 && !verbose) {
      console.log(
        pc.dim(
          `  ${hiddenStubCount} workspace node_modules ${hiddenStubCount === 1 ? "stub" : "stubs"} hidden, ${pc.bold("--verbose")} to list`,
        ),
      );
    }

    console.log();
    return;
  }

  const partialNote = plan.summary.uniqueBytesPartial
    ? " · shared hardlinks not fully counted"
    : "";
  console.log(
    `sweep: ${plan.selectedCandidateIds.length} selected, ${plan.candidates.length} found (${sizePrefix}${formatBytes(selectedBytes)} ${totalLabel} selected size${partialNote})`,
  );
  if (hiddenStubCount > 0 && !verbose) {
    console.log(`sweep: ${hiddenStubCount} workspace node_modules stubs hidden`);
  }
}

function printGroupedCandidates(
  groups: ReturnType<typeof groupCandidatesByKind>,
  exact: boolean,
  selectedIds: Set<string>,
  verbose: boolean,
): void {
  const sizePrefix = exact ? "" : "~";

  for (const group of groups) {
    const selectedInGroup = countSelected(group.entries, selectedIds);
    const groupTag = `${group.entries.length} found${
      selectedInGroup > 0 ? `, ${selectedInGroup} selected` : ""
    }`;

    if (isTTY()) {
      console.log(
        `  ${pc.bold(pc.cyan(group.label))}  ${pc.dim(groupTag)}  ${pc.yellow(
          `${sizePrefix}${formatBytes(group.totalBytes)}`,
        )}`,
      );
    } else {
      console.log(
        `sweep: group ${group.label} (${group.entries.length}) ${sizePrefix}${formatBytes(group.totalBytes)}`,
      );
    }

    for (const entry of group.entries) {
      // A partially-sized subtree undercounts - mark the row so a missing
      // unreadable chunk never reads as the real freed-bytes figure.
      const size = `${entry.bytesKnown === false ? "~" : ""}${formatBytes(entry.estimatedBytes)}`;
      const selected = selectedIds.has(entry.id);
      const badge = ` ${formatRiskBadge(entry.riskTier)}`;
      const note = insightBadge(entry);

      if (isTTY()) {
        console.log(
          `    ${candidateRail(selected, entry)} ${pc.bold(padEnd(sanitizeTerminalText(entry.name), NAME_COL))}` +
            `  ${pc.dim(sanitizeTerminalText(entry.path))}` +
            `  ${pc.yellow(`${sizePrefix}${size}`)}` +
            badge +
            note,
        );
      } else {
        console.log(
          `sweep: ${selected ? "selected" : "found"} ${sanitizeTerminalText(entry.name)} (${sanitizeTerminalText(entry.path)}) ${sizePrefix}${size}${badge}${note}`,
        );
      }
    }

    if (verbose && isTTY()) {
      // extra breathing room when every candidate is shown
    }
    console.log();
  }
}

export function printDryRunNotice(): void {
  if (!isTTY()) {
    console.log("  Dry run. No files deleted.");
    console.log();
    return;
  }
  console.log(` ${pc.dim("Dry run · nothing was deleted.")}`);
  console.log(
    `   ${pc.cyan("sweep")}      ${pc.dim("clean what is selected, after one confirmation")}`,
  );
  console.log(`   ${pc.cyan("sweep ui")}   ${pc.dim("choose item by item")}`);
  console.log();
}

export function printCleanResult(
  result: import("@kitsunekode/sweep-protocol").CleanResult,
  options: {
    trashDir?: string;
    outcomes?: import("@kitsunekode/sweep-protocol").ApplyOutcome[];
  } = {},
): void {
  // Use the observable stream, including under Bun, so a lost final apply
  // receipt cannot bypass the CLI's EPIPE handler and delivery barrier.
  const print = (line = "") => process.stdout.write(`${line}\n`);
  const duration =
    result.durationMs < 1000
      ? `${result.durationMs}ms`
      : `${(result.durationMs / 1000).toFixed(1)}s`;
  const verb = options.trashDir ? "Moved" : "Cleaned";

  if (process.stdout.isTTY) {
    print(
      `${pc.green("✓")} ${verb} ${pc.bold(result.deleted.length.toString())} items, ` +
        `~${pc.bold(pc.green(formatBytes(result.totalBytesFreed)))} estimated bytes ${options.trashDir ? "moved" : "removed"} ` +
        pc.dim(`(${duration})`),
    );
  } else {
    print(
      `sweep: done, ~${formatBytes(result.totalBytesFreed)} estimated bytes ${options.trashDir ? "moved" : "removed"} in ${duration}`,
    );
  }

  const covered = options.outcomes?.filter((outcome) => outcome.status === "covered").length ?? 0;
  const unattempted =
    options.outcomes?.filter((outcome) => outcome.status === "unattempted").length ?? 0;
  if (covered)
    print(pc.dim(`  ${covered} nested or duplicate selection(s) covered by completed operations.`));
  if (unattempted) print(pc.yellow(`  ${unattempted} selection(s) not attempted.`));

  if (options.trashDir) {
    print(
      pc.dim(
        `  restore: entries moved to ${sanitizeTerminalText(options.trashDir)}: ` +
          `delete that directory to reclaim the space.`,
      ),
    );
  }

  if (result.failedPaths.length > 0) {
    print();
    print(pc.yellow(`⚠ ${result.failedPaths.length} item(s) failed to delete:`));
    for (const { path, error } of result.failedPaths) {
      print(`  ${pc.dim(sanitizeTerminalText(path))}: ${pc.red(sanitizeTerminalText(error))}`);
    }
  }
}

export function printAborted(): void {
  console.log(pc.dim("Aborted."));
}

/** Deletion was interrupted (SIGINT) - some entries were removed, the rest untouched. */
export function printInterrupted(
  deleted: number,
  total: number,
  options: { verb?: string } = {},
): void {
  process.stdout.write("\n");
  process.stdout.write(
    pc.yellow(
      `⚠ Interrupted: ${deleted} of ${total} item(s) ${options.verb ?? "deleted"}. ` +
        `The rest were left in place.`,
    ) + "\n",
  );
}

/** Neutral message shown when the user declines a confirmation prompt. */
export function printDeclined(): void {
  console.log(pc.dim("Declined. Nothing deleted."));
}

export interface PlanInfoSummary {
  protocolVersion: string;
  createdAt: string;
  targetDir: string;
  /**
   * Canonical resolution of targetDir, when the path still resolves. Shown
   * when it differs - a spelled path through symlinks must not hide where
   * apply will actually operate.
   */
  resolvedTargetDir?: string;
  candidateCount: number;
  selectedCount: number;
  selectedBytes: number;
  estimatedTotalBytes: number;
  scannedDirs: number;
  skippedDirs: number;
  exact: boolean;
  kinds: Record<string, number>;
  risks: Record<string, number>;
}

/** `sweep inspect` - provenance + totals for a saved plan, no apply. */
export function printPlanInfo(planPath: string, summary: PlanInfoSummary): void {
  console.log(`  ${pc.bold("plan")}      ${sanitizeTerminalText(planPath)}`);
  console.log(`    target      ${sanitizeTerminalText(summary.targetDir)}`);
  if (summary.resolvedTargetDir !== undefined && summary.resolvedTargetDir !== summary.targetDir)
    console.log(`    resolves to ${sanitizeTerminalText(summary.resolvedTargetDir)}`);
  console.log(`    created     ${sanitizeTerminalText(summary.createdAt)}`);
  console.log(`    protocol    v${summary.protocolVersion}`);
  console.log(
    `    candidates  ${summary.candidateCount} ` +
      pc.dim(
        `(${Object.entries(summary.kinds)
          .map(([kind, n]) => `${n} ${kind}`)
          .join(", ")})`,
      ),
  );
  console.log(
    `    risk        ${Object.entries(summary.risks)
      .map(([tier, n]) => `${n} ${tier}`)
      .join(", ")}`,
  );
  console.log(
    `    selected    ${summary.selectedCount} items · ${formatBytes(summary.selectedBytes)}`,
  );
  console.log(
    `    scanned     ${summary.scannedDirs} dirs · ~${formatBytes(summary.estimatedTotalBytes)}` +
      (summary.skippedDirs > 0 ? pc.yellow(` · ${summary.skippedDirs} skipped (unreadable)`) : ""),
  );
  console.log(`    exact sizes ${summary.exact ? pc.green("yes") : pc.dim("no")}`);
  console.log();
  console.log(pc.dim(`  apply with: sweep apply --plan ${sanitizeTerminalText(planPath)}`));
}

export interface StatsSession {
  ts: string;
  targetDir: string;
  deleted: number;
  bytesFreed: number;
  failed: number;
  interrupted: boolean;
  trashDir?: string;
}

export interface StatsTotals {
  sessions: number;
  totalDeleted: number;
  totalBytesFreed: number;
  totalFailed: number;
}

function formatStatusProjectDuration(project: { idleDays: number; idleMs: number }): string {
  if (project.idleMs < 86_400_000) {
    if (project.idleMs >= 3_600_000) {
      const hours = Math.floor(project.idleMs / 3_600_000);
      return `${hours} ${hours === 1 ? "hour" : "hours"}`;
    }
    const minutes = Math.max(1, Math.floor(project.idleMs / 60_000));
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  return `${project.idleDays} ${project.idleDays === 1 ? "day" : "days"}`;
}

function formatStatusWorktreeTag(project: {
  worktreeOf?: string;
  worktreeState?: "merged" | "upstream_gone";
}): string {
  if (project.worktreeOf === undefined) return "";
  const repo = sanitizeTerminalText(
    project.worktreeOf
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || project.worktreeOf,
  );
  const state =
    project.worktreeState === "merged"
      ? "merged"
      : project.worktreeState === "upstream_gone"
        ? "branch missing"
        : "worktree";
  return ` (${repo} · ${state})`;
}

function printStatusCoverageNote(status: StatusSummary): void {
  if (status.complete) return;
  const parts: string[] = [];
  if (status.skippedDirs > 0) {
    parts.push(
      `${status.skippedDirs} folder${status.skippedDirs === 1 ? "" : "s"} could not be read`,
    );
  }
  if (status.bytesPartial) {
    parts.push(
      `${status.partialByteCount} item${status.partialByteCount === 1 ? "" : "s"} partially sized`,
    );
  }
  if (parts.length > 0) {
    console.log(pc.yellow(`  incomplete scan: ${parts.join(" · ")}`));
  }
}

function formatStatusBytes(bytes: number, partial?: boolean): string {
  return `${partial ? "~" : ""}${formatBytes(bytes)}`;
}

function formatGuardedItemsLine(status: StatusSummary): string {
  const bytesNote =
    status.protectedBytes > 0
      ? ` (${formatStatusBytes(status.protectedBytes, status.protectedBytesPartial)})`
      : "";
  return `  ${status.protectedCount} guarded item(s) found${bytesNote}, never counted as space to free`;
}

function printStatusProjectSection(title: string, projects: StatusSummary["projects"]): void {
  console.log();
  console.log(pc.dim(`  ${title}`));
  const labels = projects.map(
    (project) => `${sanitizeTerminalText(project.name)}${formatStatusWorktreeTag(project)}`,
  );
  const nameWidth = Math.max(0, ...labels.map((label) => label.length));
  for (const [index, project] of projects.entries()) {
    const label = labels[index]!;
    console.log(
      `  ${label.padEnd(nameWidth)}  ${formatStatusBytes(project.bytes, project.bytesPartial).padStart(9)}  ${pc.dim(
        formatStatusProjectDuration(project),
      )}`,
    );
  }
}

/** `sweep status` - what could be freed now, answer first. */
export function printStatusSummary(status: StatusSummary): void {
  const hasReclaimable = status.reclaimableBytes > 0 || status.kinds.length > 0;
  if (!hasReclaimable) {
    if (status.protectedCount > 0) {
      console.log(pc.dim("  Nothing automatically reclaimable here."));
      console.log(pc.dim(formatGuardedItemsLine(status)));
    } else {
      console.log(pc.dim("  Nothing to free here."));
    }
    printStatusCoverageNote(status);
    return;
  }

  const headlineParts: string[] = [];
  if (status.finishedWorktrees.projects > 0) {
    headlineParts.push(
      `${formatStatusBytes(status.finishedWorktrees.bytes, status.finishedWorktrees.bytesPartial)} in ${status.finishedWorktrees.projects} finished worktree${
        status.finishedWorktrees.projects === 1 ? "" : "s"
      }`,
    );
  }
  if (status.idle.projects > 0) {
    headlineParts.push(
      `${formatStatusBytes(status.idle.bytes, status.idle.bytesPartial)} in ${status.idle.projects} project${
        status.idle.projects === 1 ? "" : "s"
      } idle ${status.idle.windowLabel}`,
    );
  }
  const suffix = headlineParts.length > 0 ? pc.dim(` · ${headlineParts.join(" · ")}`) : "";
  const totalSize = formatStatusBytes(status.reclaimableBytes, status.bytesPartial);
  const uniqueBytesPartial = status.uniqueBytesPartial === true;
  const hasSharedHardlinks =
    !uniqueBytesPartial &&
    status.uniqueReclaimableBytes !== undefined &&
    status.uniqueReclaimableBytes < status.reclaimableBytes;
  if (hasSharedHardlinks) {
    console.log(
      `  ${pc.bold(pc.green(`about ${formatBytes(status.uniqueReclaimableBytes!)} freed`))} ` +
        pc.dim(`(${totalSize} apparent · shared hardlinks)`) +
        suffix,
    );
  } else if (uniqueBytesPartial) {
    console.log(
      `  ${pc.bold(pc.green(totalSize))} you could free ` +
        pc.dim("(apparent · shared hardlinks not fully counted)") +
        suffix,
    );
  } else {
    console.log(`  ${pc.bold(pc.green(totalSize))} you could free${suffix}`);
  }
  if (status.protectedCount > 0) {
    console.log(pc.dim(formatGuardedItemsLine(status)));
  }
  if (status.branchMissingWorktrees.projects > 0) {
    console.log(
      pc.yellow(
        `  ${status.branchMissingWorktrees.projects} worktree${
          status.branchMissingWorktrees.projects === 1 ? "" : "s"
        } with tracking branch missing (${formatStatusBytes(status.branchMissingWorktrees.bytes, status.branchMissingWorktrees.bytesPartial)}) · check git`,
      ),
    );
  }
  printStatusCoverageNote(status);
  console.log();
  const width = Math.max(0, ...status.kinds.map((entry) => entry.kind.length));
  for (const entry of status.kinds) {
    console.log(
      `  ${sanitizeTerminalText(entry.kind).padEnd(width)}  ${formatStatusBytes(entry.bytes, entry.bytesPartial).padStart(9)}  ${pc.dim(
        `${entry.count} item${entry.count === 1 ? "" : "s"}`,
      )}`,
    );
  }
  if (status.finishedWorktrees.items.length > 0) {
    printStatusProjectSection("Finished worktrees", status.finishedWorktrees.items);
  }
  if (status.projects.length > 0) {
    printStatusProjectSection(`Idle ${status.idle.windowLabel}`, status.projects);
  }
}

/** `sweep stats` - retained estimated cleanup bytes plus recent sessions. */
export function printStatsSummary(
  totals: StatsTotals,
  recent: StatsSession[],
  historyFile: string,
  totalSessionCount: number,
): void {
  if (totalSessionCount === 0) {
    console.log(pc.dim("No cleanup history yet. Run sweep clean to start the counter."));
    return;
  }

  console.log(
    `  ${pc.bold(pc.green(formatBytes(totals.totalBytesFreed)))} estimated bytes removed or moved ` +
      pc.dim(`across ${totals.sessions} cleanup${totals.sessions === 1 ? "" : "s"}`),
  );
  if (totals.totalFailed > 0) {
    console.log(pc.dim(`  ${totals.totalFailed} item(s) failed to delete in retained history`));
  }
  console.log();

  for (const entry of recent) {
    const stamp = entry.ts.slice(0, 19).replace("T", " ");
    const flags = [entry.trashDir ? "trash" : null, entry.interrupted ? "interrupted" : null]
      .filter(Boolean)
      .join(", ");
    console.log(
      `  ${pc.dim(stamp)}  ${formatBytes(entry.bytesFreed).padStart(9)}  ` +
        `${entry.deleted} item(s)  ${pc.dim(sanitizeTerminalText(entry.targetDir))}` +
        (flags ? pc.yellow(`  (${flags})`) : ""),
    );
  }
  if (totalSessionCount > recent.length) {
    console.log(pc.dim(`  … ${totalSessionCount - recent.length} older session(s)`));
  }
  console.log(pc.dim(`  log: ${sanitizeTerminalText(historyFile)}`));
}

export function printError(message: string): void {
  // Error strings often embed filesystem paths (ENOENT messages quote the
  // failed path verbatim) - sanitize at the chokepoint so every caller is
  // covered, not just the ones that remembered to escape their input.
  console.error(`\n  ${pc.red("✗")} ${sanitizeMultilineTerminalText(message)}\n`);
}
export { printInitNextSteps, printInitReport, type InitFinding, type InitReport } from "./init.js";
