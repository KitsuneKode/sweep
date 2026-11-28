import pc from "picocolors";
import type { SpaceCategory, SpaceCategoryId, SpaceReport } from "@kitsunekode/sweep-protocol";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import { formatBytes, formatScanElapsed } from "./bytes.js";

export interface SpaceReportDisplayOptions {
  columns?: number;
  quiet?: boolean;
  verbose?: boolean;
}

const CATEGORY_COLOR: Record<SpaceCategoryId, (text: string) => string> = {
  apps: pc.blue,
  developer: pc.cyan,
  photos: pc.magenta,
  videos: pc.magenta,
  music: pc.magenta,
  documents: pc.yellow,
  downloads: pc.yellow,
  system_data: pc.dim,
  caches: pc.green,
  trash: pc.red,
  other: pc.dim,
};

function columnsNow(): number {
  return process.stdout.columns ?? 100;
}

function primaryBytes(category: SpaceCategory, metric: SpaceReport["metric"]): number {
  return metric === "apparent"
    ? (category.apparentBytes ?? 0)
    : (category.allocatedBytes ?? category.apparentBytes ?? 0);
}

function visibleCategories(report: SpaceReport): SpaceCategory[] {
  return [...report.categories].sort(
    (a, b) => primaryBytes(b, report.metric) - primaryBytes(a, report.metric),
  );
}

function dotBar(report: SpaceReport, width: number): string {
  const rows = visibleCategories(report).filter(
    (category) => primaryBytes(category, report.metric) > 0,
  );
  const total = rows.reduce((sum, category) => sum + primaryBytes(category, report.metric), 0);
  if (total <= 0 || width <= 0) return "";
  let remaining = width;
  const parts: string[] = [];
  rows.forEach((category, index) => {
    const share = primaryBytes(category, report.metric) / total;
    const count =
      index === rows.length - 1
        ? remaining
        : Math.min(remaining, Math.max(1, Math.round(width * share)));
    remaining -= count;
    if (count > 0) parts.push(CATEGORY_COLOR[category.id]("•".repeat(count)));
  });
  return parts.join("");
}

function insightLine(report: SpaceReport): string {
  const incomplete = report.coverage.complete
    ? "complete scan"
    : `incomplete: ${report.coverage.incompleteReasons.join(", ")}`;
  const files = `${report.coverage.scannedFiles.toLocaleString()} files`;
  return pc.dim(`${files} · ${incomplete} · report only, nothing is queued or removed`);
}

/** Format the compact storage card as a string so tests and capture tooling can inspect it exactly. */
export function formatSpaceReport(
  report: SpaceReport,
  options: SpaceReportDisplayOptions = {},
): string {
  const columns = Math.max(52, options.columns ?? columnsNow());
  const rows = visibleCategories(report);
  const walkedTotal = report.categories.reduce(
    (sum, category) => sum + primaryBytes(category, report.metric),
    0,
  );
  const target = sanitizeTerminalText(report.targetDir);
  const lines: string[] = [];

  if (options.quiet) {
    const volumeFree = report.volume?.availableBytes;
    return `sweep space: ${formatBytes(walkedTotal)} in ${target}${volumeFree !== undefined ? ` · ${formatBytes(volumeFree)} free` : ""} · read-only\n`;
  }

  const volumeUsed = report.volume?.usedBytes;
  const volumeTotal = report.volume?.totalBytes;
  const headline =
    volumeUsed !== undefined && report.scope === "volume"
      ? `${formatBytes(volumeUsed)} of ${volumeTotal !== undefined ? formatBytes(volumeTotal) : "disk"} used`
      : `${formatBytes(walkedTotal)} inside ${target}`;
  lines.push(`${pc.bold(pc.cyan("sweep"))}  ${pc.dim("where your space goes")}`);
  lines.push(
    `${pc.bold(headline)}${report.volume?.availableBytes !== undefined ? pc.dim(`  ·  ${formatBytes(report.volume.availableBytes)} free`) : ""}`,
  );

  const barWidth = Math.min(56, Math.max(28, columns - 24));
  const bar = dotBar(report, barWidth);
  if (bar) lines.push(bar);

  const shown = rows.filter(
    (category) => primaryBytes(category, report.metric) > 0 || category.fileCount > 0,
  );
  const legendRows = options.verbose ? shown : shown.slice(0, columns >= 88 ? 8 : 6);
  const itemWidth = columns >= 100 ? 30 : columns >= 78 ? 34 : columns - 4;
  const perLine = columns >= 100 ? 3 : columns >= 78 ? 2 : 1;
  for (let index = 0; index < legendRows.length; index += perLine) {
    const chunk = legendRows.slice(index, index + perLine);
    lines.push(
      chunk
        .map((category) => {
          const bytes = category.bytesKnown
            ? formatBytes(primaryBytes(category, report.metric))
            : "unknown";
          const label = `● ${category.label} ${bytes}`.padEnd(itemWidth);
          return CATEGORY_COLOR[category.id]("●") + label.slice(1);
        })
        .join("")
        .trimEnd(),
    );
  }
  if (!options.verbose && shown.length > legendRows.length) {
    lines.push(pc.dim(`  +${shown.length - legendRows.length} more categories · use --verbose`));
  }

  const developer = report.categories.find((category) => category.id === "developer");
  if (developer && primaryBytes(developer, report.metric) > 0) {
    lines.push(
      pc.dim(
        `Developer space is only a report here; review artifacts inside a project with sweep ui <project>.`,
      ),
    );
  }
  lines.push(insightLine(report));
  lines.push(pc.dim(`${formatScanElapsed(report.elapsedMs)} · ${report.metric} bytes · js engine`));
  return `${lines.join("\n")}\n`;
}

export function printSpaceReport(
  report: SpaceReport,
  options: SpaceReportDisplayOptions = {},
): void {
  process.stdout.write(formatSpaceReport(report, options));
}
