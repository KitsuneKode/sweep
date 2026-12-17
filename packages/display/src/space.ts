import type { SpaceCategory, SpaceCategoryId, SpaceReport } from "@kitsunekode/sweep-protocol";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import { formatBytes, formatScanElapsed } from "./bytes.js";

type ColorDepth = "none" | "16" | "256" | "truecolor";
function depth(): ColorDepth {
  if (process.env.NO_COLOR !== undefined || !process.stdout.isTTY) return "none";
  if (process.env.COLORTERM === "truecolor" || process.env.COLORTERM === "24bit")
    return "truecolor";
  if ((process.env.TERM ?? "").includes("256color")) return "256";
  return "16";
}
function hexRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}
function xterm256(hex: string): number {
  const [r, g, b] = hexRgb(hex);
  const cube = (v: number) => Math.round((v / 255) * 5);
  return 16 + 36 * cube(r) + 6 * cube(g) + cube(b);
}
function color(hex: string, ansiIndex: number, bright = false): (text: string) => string {
  const mode = depth();
  if (mode === "none") return (text) => text;
  if (mode === "truecolor") {
    const [r, g, b] = hexRgb(hex);
    return (text) => `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
  }
  if (mode === "256") {
    const n = xterm256(hex);
    return (text) => `\x1b[38;5;${n}m${text}\x1b[39m`;
  }
  const code = (bright ? 90 : 30) + ansiIndex;
  return (text) => `\x1b[${code}m${text}\x1b[39m`;
}
const bold = (text: string) => (depth() === "none" ? text : `\x1b[1m${text}\x1b[22m`);
const dim = (text: string) => (depth() === "none" ? text : `\x1b[2m${text}\x1b[22m`);
const accent = color("#5faaff", 4, true);

/** Direction C+ disk category tokens plus glyph identity that survives NO_COLOR. */
const CATEGORY_STYLE: Record<SpaceCategoryId, { paint: (text: string) => string; glyph: string }> =
  {
    apps: { paint: color("#55ccff", 4, true), glyph: "A" },
    developer: { paint: color("#c299ff", 5, true), glyph: "D" },
    photos: { paint: color("#ff77aa", 5, true), glyph: "P" },
    videos: { paint: color("#dd88ff", 5), glyph: "V" },
    music: { paint: color("#77ee77", 2, true), glyph: "M" },
    documents: { paint: color("#55e5e5", 6, true), glyph: "O" },
    downloads: { paint: color("#d4e055", 3, true), glyph: "W" },
    system_data: { paint: color("#b0a89e", 7), glyph: "S" },
    caches: { paint: color("#55e5e5", 6), glyph: "C" },
    trash: { paint: color("#ff8855", 1, true), glyph: "T" },
    other: { paint: color("#e0b877", 3), glyph: "?" },
  };

export interface SpaceReportDisplayOptions {
  columns?: number;
  quiet?: boolean;
  verbose?: boolean;
}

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
    if (count > 0)
      parts.push(
        CATEGORY_STYLE[category.id].paint(CATEGORY_STYLE[category.id].glyph.repeat(count)),
      );
  });
  return parts.join("");
}

function insightLine(report: SpaceReport): string {
  const incomplete = report.coverage.complete
    ? "complete scan"
    : `incomplete: ${report.coverage.incompleteReasons.join(", ")}`;
  const files = `${report.coverage.scannedFiles.toLocaleString()} files`;
  return dim(`${files} · ${incomplete} · report only, nothing is queued or removed`);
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
  lines.push(`${accent(bold("◆ sweep"))} ${dim("space")}  ${dim("where your space goes")}`);
  lines.push(
    `${bold(headline)}${report.volume?.availableBytes !== undefined ? dim(`  ·  ${formatBytes(report.volume.availableBytes)} free`) : ""}`,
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
          const label = `${CATEGORY_STYLE[category.id].glyph} ${category.label} ${bytes}`.padEnd(
            itemWidth,
          );
          return (
            CATEGORY_STYLE[category.id].paint(CATEGORY_STYLE[category.id].glyph) + label.slice(1)
          );
        })
        .join("")
        .trimEnd(),
    );
  }
  if (!options.verbose && shown.length > legendRows.length) {
    lines.push(dim(`  +${shown.length - legendRows.length} more categories · use --verbose`));
  }

  const developer = report.categories.find((category) => category.id === "developer");
  if (developer && primaryBytes(developer, report.metric) > 0) {
    lines.push(
      dim(
        `Developer space is only a report here; review artifacts inside a project with sweep ui <project>.`,
      ),
    );
  }
  lines.push(insightLine(report));
  lines.push(
    dim(
      `${formatScanElapsed(report.elapsedMs)} · ${report.metric} bytes · ${report.engine} engine`,
    ),
  );
  return `${lines.join("\n")}\n`;
}

export function printSpaceReport(
  report: SpaceReport,
  options: SpaceReportDisplayOptions = {},
): void {
  process.stdout.write(formatSpaceReport(report, options));
}
