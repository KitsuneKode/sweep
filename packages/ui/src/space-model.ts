import {
  SPACE_CATEGORY_IDS,
  SPACE_CATEGORY_LABELS,
  type SpaceCategory,
  type SpaceCategoryId,
  type SpaceCategoryProgress,
  type SpaceMetric,
  type SpaceReport,
} from "@kitsunekode/sweep-protocol";
import type { DiskCategory } from "./theme.js";

export const SPACE_DISK_CATEGORY: Record<SpaceCategoryId, DiskCategory> = {
  apps: "apps",
  developer: "developer",
  photos: "photos",
  videos: "videos",
  music: "music",
  documents: "documents",
  downloads: "downloads",
  system_data: "system",
  caches: "caches",
  trash: "trash",
  other: "other",
};

export interface SpaceListCategory {
  id: SpaceCategoryId;
  label: string;
  bytes?: number | undefined;
  fileCount: number;
  nameCount: number;
  bytesKnown: boolean;
  insight: string;
  actionability: "info_only";
}

export function primarySpaceBytes(
  category: Pick<SpaceCategory, "allocatedBytes" | "apparentBytes">,
  metric: SpaceMetric,
): number | undefined {
  const value = metric === "apparent" ? category.apparentBytes : category.allocatedBytes;
  return value ?? category.apparentBytes ?? category.allocatedBytes;
}

function fromProgress(category: SpaceCategoryProgress, metric: SpaceMetric): SpaceListCategory {
  return {
    id: category.id,
    label: SPACE_CATEGORY_LABELS[category.id],
    ...(primarySpaceBytes(category, metric) !== undefined
      ? { bytes: primarySpaceBytes(category, metric) }
      : {}),
    fileCount: category.fileCount,
    nameCount: category.nameCount,
    bytesKnown: category.bytesKnown,
    insight: "",
    actionability: "info_only",
  };
}

function fromReport(category: SpaceCategory, metric: SpaceMetric): SpaceListCategory {
  return {
    id: category.id,
    label: category.label,
    ...(primarySpaceBytes(category, metric) !== undefined
      ? { bytes: primarySpaceBytes(category, metric) }
      : {}),
    fileCount: category.fileCount,
    nameCount: category.nameCount,
    bytesKnown: category.bytesKnown,
    insight: category.insight,
    actionability: category.actionability,
  };
}

/** The complete fixed taxonomy in report/progress order, with zeroes filled in while scanning. */
export function spaceListCategories(
  report: SpaceReport | undefined,
  progress: readonly SpaceCategoryProgress[] | undefined,
  metric: SpaceMetric,
): SpaceListCategory[] {
  const progressById = new Map((progress ?? []).map((category) => [category.id, category]));
  if (!report) {
    return SPACE_CATEGORY_IDS.map((id) =>
      fromProgress(
        progressById.get(id) ?? {
          id,
          fileCount: 0,
          nameCount: 0,
          bytesKnown: true,
        },
        metric,
      ),
    );
  }
  const reportById = new Map(report.categories.map((category) => [category.id, category]));
  return SPACE_CATEGORY_IDS.map((id) => {
    const category = reportById.get(id);
    if (category) return fromReport(category, metric);
    return fromProgress(
      progressById.get(id) ?? { id, fileCount: 0, nameCount: 0, bytesKnown: true },
      metric,
    );
  });
}

/** Legend and bar order is the fixed taxonomy, matching the storage-card spec. */
export function orderedSpaceCategories(
  categories: readonly SpaceListCategory[],
): SpaceListCategory[] {
  const byId = new Map(categories.map((category) => [category.id, category]));
  return SPACE_CATEGORY_IDS.flatMap((id) => {
    const category = byId.get(id);
    return category ? [category] : [];
  });
}

export function totalSpaceBytes(categories: readonly SpaceListCategory[]): number {
  return categories.reduce((sum, category) => sum + (category.bytes ?? 0), 0);
}

export function moveSpaceCursor(
  cursor: number,
  key: "up" | "down" | "left" | "right" | "home" | "end",
  count: number,
  columns: number,
): number {
  if (count <= 0) return 0;
  const clamp = (value: number) => Math.max(0, Math.min(count - 1, value));
  if (key === "home") return 0;
  if (key === "end") return count - 1;
  if (key === "left") return clamp(cursor - 1);
  if (key === "right") return clamp(cursor + 1);
  if (key === "up") return clamp(cursor - Math.max(1, columns));
  return clamp(cursor + Math.max(1, columns));
}

const PERSONAL = new Set<SpaceCategoryId>(["photos", "videos", "music", "documents", "downloads"]);

function sizePhrase(category: SpaceListCategory, formatBytes: (bytes: number) => string): string {
  return category.bytesKnown && category.bytes !== undefined
    ? formatBytes(category.bytes)
    : "on-disk unknown";
}

/** One calm sentence for the focused category. There is deliberately no action suffix. */
export function spaceCategorySentence(options: {
  category: SpaceListCategory;
  report?: SpaceReport | undefined;
  scanning: boolean;
  formatBytes: (bytes: number) => string;
}): string {
  const { category, report, scanning, formatBytes } = options;
  const size = sizePhrase(category, formatBytes);
  const nonLocal = report?.coverage.accountingCaveats.includes("non_local_filesystem") === true;
  if (nonLocal) {
    return `${category.label}: ${size}. Read-only measurement on a non-local filesystem; review and cleanup are disabled.`;
  }
  if (PERSONAL.has(category.id)) {
    return `${category.label}: ${size}. Personal files are info-only. Sweep never queues or removes them.`;
  }
  if (category.id === "developer") {
    return `Developer: ${size}. read-only in this release; review artifacts inside a project with sweep ui <project>.`;
  }
  if (category.id === "caches") {
    return `Caches: ${size}. read-only in this release; no cache cleanup action is available here.`;
  }
  if (category.id === "trash") {
    return `Trash: ${size}. read-only in this release; emptying Trash is not available here.`;
  }
  if (scanning) return `${category.label}: ${size} so far. Information only.`;
  return `${category.label}: ${size}. Information only; nothing is queued or removed.`;
}

/** Whether any report condition requires action surfaces to be absent. They are absent unconditionally in 0.6.0. */
export function spaceCoverageDisablesActions(report: SpaceReport | undefined): boolean {
  if (!report) return true;
  return (
    report.cached ||
    report.redacted ||
    !report.coverage.complete ||
    report.coverage.accountingCaveats.includes("non_local_filesystem") ||
    report.actions.length > 0
  );
}
