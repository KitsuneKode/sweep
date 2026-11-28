import {
  closeSync,
  existsSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import {
  SCAN_RESOURCE_PROFILES,
  candidateKindFromName,
  type ResourceProfile,
  type SpaceCategory,
  type SpaceCategoryId,
  type SpaceCoverage,
  type SpaceIncompleteReason,
  type SpaceMetric,
  type SpaceReport,
  type SpaceCacheSnapshot,
  type SpaceCategoryProgress,
  type SpaceScope,
  type SpaceScopeExclusion,
} from "@kitsunekode/sweep-protocol";
import { checkedBytes, ResourceLimitError } from "./resource-budget.js";
import { checkPosixTrust, sweepConfigDir } from "./config.js";
import { GuardrailError } from "./guardrails.js";
import { HardlinkTracker, scan } from "./scanner.js";

export interface ScanSpaceOptions {
  scope?: SpaceScope;
  metric?: SpaceMetric;
  resourceProfile?: ResourceProfile;
  signal?: AbortSignal;
  onProgress?: (info: {
    scannedDirs: number;
    scannedFiles: number;
    skippedDirs: number;
    currentDir?: string;
    categories: SpaceCategoryProgress[];
  }) => void;
}

const CATEGORY_DEFS: Record<SpaceCategoryId, { label: string; insight: string }> = {
  apps: { label: "Apps", insight: "Applications and sealed app bundles. Information only." },
  developer: {
    label: "Developer",
    insight:
      "Project artifacts and development tool data. Review inside a project before anything is removed.",
  },
  photos: { label: "Photos", insight: "Personal photos are information only." },
  videos: { label: "Videos", insight: "Personal videos are information only." },
  music: { label: "Music", insight: "Personal music is information only." },
  documents: { label: "Documents", insight: "Documents and Desktop files are information only." },
  downloads: { label: "Downloads", insight: "Downloads are information only." },
  system_data: {
    label: "System data",
    insight: "Operating-system data and unclassified volume use. Information only.",
  },
  caches: {
    label: "Caches",
    insight: "Regenerable cache locations. Information only in this report.",
  },
  trash: {
    label: "Trash",
    insight: "Trash is reported separately. Information only in this report.",
  },
  other: { label: "Other", insight: "Files outside the named categories. Information only." },
};

const PHOTO_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  ".tif",
  ".tiff",
  ".bmp",
  ".raw",
  ".dng",
  ".cr2",
  ".nef",
  ".arw",
  ".svg",
]);
const VIDEO_EXTENSIONS = new Set([
  ".mp4",
  ".mov",
  ".m4v",
  ".mkv",
  ".avi",
  ".webm",
  ".wmv",
  ".flv",
  ".mpeg",
  ".mpg",
  ".3gp",
]);
const MUSIC_EXTENSIONS = new Set([
  ".mp3",
  ".flac",
  ".aac",
  ".m4a",
  ".ogg",
  ".opus",
  ".wav",
  ".aiff",
  ".alac",
  ".wma",
]);
const SOURCE_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".go",
  ".py",
  ".rb",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".php",
  ".lua",
  ".zig",
  ".toml",
  ".yaml",
  ".yml",
  ".json",
]);
const DOCUMENT_EXTENSIONS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".txt",
  ".md",
  ".epub",
  ".pages",
  ".numbers",
  ".key",
]);
const PERSONAL_DIR_KINDS: Array<[string, SpaceCategoryId]> = [
  ["downloads", "downloads"],
  ["pictures", "photos"],
  ["photos", "photos"],
  ["movies", "videos"],
  ["videos", "videos"],
  ["music", "music"],
  ["documents", "documents"],
  ["desktop", "documents"],
];
const CACHE_DIR_NAMES = new Set([
  ".cache",
  "caches",
  "cache",
  ".npm",
  ".pnpm-store",
  ".bun",
  ".cargo",
  ".rustup",
  ".gradle",
  ".m2",
  ".nuget",
  ".cocoapods",
]);
const SYSTEM_TOP_LEVEL = new Set([
  "bin",
  "boot",
  "etc",
  "lib",
  "lib64",
  "opt",
  "root",
  "sbin",
  "snap",
  "system",
  "usr",
  "var",
]);

interface MutableCategory {
  id: SpaceCategoryId;
  allocatedBytes: number;
  apparentBytes: number;
  fileCount: number;
  nameCount: number;
  bytesKnown: boolean;
}

function emptyCategories(): Map<SpaceCategoryId, MutableCategory> {
  return new Map(
    (Object.keys(CATEGORY_DEFS) as SpaceCategoryId[]).map((id) => [
      id,
      { id, allocatedBytes: 0, apparentBytes: 0, fileCount: 0, nameCount: 0, bytesKnown: true },
    ]),
  );
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf(".");
  return index <= 0 ? "" : name.slice(index).toLowerCase();
}

function pathSegments(relativePath: string): string[] {
  return relativePath
    .split(sep)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

function classifyName(relativePath: string, name: string): SpaceCategoryId {
  const segments = pathSegments(relativePath);
  const lowerName = name.toLowerCase();
  const all = [...segments];

  if (
    all.includes(".trash") ||
    all.includes("$recycle.bin") ||
    all.includes("recycle bin") ||
    (all.includes(".local") && all.includes("share") && all.includes("trash"))
  ) {
    return "trash";
  }

  // Personal roots win over every artifact/cache/catalog rule. This is the
  // conservative direction: personal files can never become actionable here.
  for (const [dirName, category] of PERSONAL_DIR_KINDS) {
    if (all.includes(dirName)) return category;
  }

  if (all.some((part) => part.endsWith(".app") || part.endsWith(".framework"))) return "apps";
  if (all.includes("applications") || all.includes("program files")) return "apps";

  if (
    all.includes(".git") ||
    all.some((part) => candidateKindFromName(part) !== "custom") ||
    lowerName.endsWith(".tsbuildinfo")
  ) {
    return "developer";
  }

  if (all.some((part) => CACHE_DIR_NAMES.has(part))) return "caches";

  const ext = extensionOf(lowerName);
  if (PHOTO_EXTENSIONS.has(ext)) return "photos";
  if (VIDEO_EXTENSIONS.has(ext)) return "videos";
  if (MUSIC_EXTENSIONS.has(ext)) return "music";
  if (DOCUMENT_EXTENSIONS.has(ext)) return "documents";
  if (SOURCE_EXTENSIONS.has(ext)) return "developer";

  if (segments.length > 0 && SYSTEM_TOP_LEVEL.has(segments[0]!)) return "system_data";
  return "other";
}

function mountInfo(targetDir: string): { mountPoint: string; fsType?: string } {
  try {
    const target = resolve(targetDir);
    let best: string = sep;
    let fsType: string | undefined;
    for (const line of readFileSync("/proc/mounts", "utf8").split("\n")) {
      const [device, mount, type] = line.split(" ");
      if (!device || !mount || !type) continue;
      const mountPoint = mount.replace(/\\040/g, " ");
      const within =
        target === mountPoint ||
        (mountPoint === sep ? target.startsWith(sep) : target.startsWith(`${mountPoint}/`));
      if (within && mountPoint.length >= best.length) {
        best = mountPoint;
        fsType = type;
      }
    }
    return { mountPoint: best, ...(fsType ? { fsType } : {}) };
  } catch {
    return { mountPoint: isVolumeRoot(targetDir) ? targetDir : sep };
  }
}

const NON_LOCAL_FS_TYPES = new Set([
  "nfs",
  "nfs4",
  "smb",
  "cifs",
  "9p",
  "virtiofs",
  "drvfs",
  "autofs",
]);

// The JavaScript fallback is fail-closed: only simple local Linux filesystem
// families are qualified. Unknown fuse/network/virtual accounting domains are
// refused instead of producing authoritative-looking but incomparable totals.
const QUALIFIED_LOCAL_FS_TYPES = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "f2fs",
  "tmpfs",
  "overlay",
  "vfat",
  "exfat",
  "ntfs3",
]);

function qualifiedLocalFilesystem(fsType: string | undefined): boolean {
  return fsType !== undefined && QUALIFIED_LOCAL_FS_TYPES.has(fsType);
}

function categoryProgress(
  categories: Map<SpaceCategoryId, MutableCategory>,
): SpaceCategoryProgress[] {
  return [...categories.values()].map((category) => ({
    id: category.id,
    ...(category.bytesKnown
      ? { allocatedBytes: category.allocatedBytes, apparentBytes: category.apparentBytes }
      : { apparentBytes: category.apparentBytes, unknownReason: "tcc_or_permission" as const }),
    fileCount: category.fileCount,
    nameCount: category.nameCount,
    bytesKnown: category.bytesKnown,
  }));
}

/** Replace every user-derived location in a report with closed placeholder tokens. */
export function redactSpaceReport(report: SpaceReport): SpaceReport {
  const copy = JSON.parse(JSON.stringify(report)) as SpaceReport;
  copy.targetDir =
    copy.scope === "home" ? "<home>" : copy.scope === "volume" ? "<volume>" : "<target>";
  if (copy.volume) {
    copy.volume.mountPoint = "<volume-1>";
    if (copy.volume.fsType !== undefined) {
      copy.volume.fsType = QUALIFIED_LOCAL_FS_TYPES.has(copy.volume.fsType)
        ? copy.volume.fsType
        : "<unknown>";
    }
  }
  copy.redacted = true;
  return copy;
}

function readCacheSaltFile(saltPath: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(saltPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const existing = readFileSync(fd);
    return existing.length === 32 ? existing : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function localCacheSalt(configDir: string): Buffer | undefined {
  const saltPath = join(configDir, "space-cache.key");
  try {
    if (existsSync(saltPath)) return readCacheSaltFile(saltPath);
    const salt = randomBytes(32);
    const fd = openSync(
      saltPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      0o600,
    );
    try {
      writeAll(fd, salt);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return salt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return readCacheSaltFile(saltPath);
    }
    return undefined;
  }
}

function cacheKey(
  targetDir: string,
  report: Pick<SpaceReport, "scope" | "metric">,
  salt: Buffer,
): string | undefined {
  try {
    const stat = lstatSync(targetDir, { bigint: true });
    return createHmac("sha256", salt)
      .update(
        `${targetDir}\0${stat.dev.toString()}\0${stat.ino.toString()}\0${report.scope}\0${process.platform}`,
      )
      .digest("hex");
  } catch {
    return undefined;
  }
}

function cacheSnapshot(targetDir: string, report: SpaceReport, key: string): SpaceCacheSnapshot {
  return {
    protocolVersion: report.protocolVersion,
    cacheVersion: "1",
    key,
    createdAt: report.createdAt,
    scope: report.scope,
    engine: report.engine,
    metric: report.metric,
    ...(report.volume
      ? {
          volume: {
            ...(report.volume.totalBytes !== undefined
              ? { totalBytes: report.volume.totalBytes }
              : {}),
            ...(report.volume.usedBytes !== undefined
              ? { usedBytes: report.volume.usedBytes }
              : {}),
            ...(report.volume.availableBytes !== undefined
              ? { availableBytes: report.volume.availableBytes }
              : {}),
            ...(report.volume.estimatedPurgeableBytes !== undefined
              ? { estimatedPurgeableBytes: report.volume.estimatedPurgeableBytes }
              : {}),
            ...(report.volume.snapshotCount !== undefined
              ? { snapshotCount: report.volume.snapshotCount }
              : {}),
            bytesBasis: report.volume.bytesBasis,
            accountingDomainComparable: report.volume.accountingDomainComparable,
          },
        }
      : {}),
    coverage: report.coverage,
    categories: report.categories.map((category) => ({
      id: category.id,
      ...(category.allocatedBytes !== undefined ? { allocatedBytes: category.allocatedBytes } : {}),
      ...(category.apparentBytes !== undefined ? { apparentBytes: category.apparentBytes } : {}),
      fileCount: category.fileCount,
      nameCount: category.nameCount,
      bytesKnown: category.bytesKnown,
      ...(category.unknownReason !== undefined ? { unknownReason: category.unknownReason } : {}),
    })),
  };
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written === 0) throw new Error("short space cache write");
    offset += written;
  }
}

/** Read the aggregate L4 snapshot only when its keyed local target identity matches. */
export function readSpaceCacheSnapshot(
  targetDir: string,
  report: Pick<SpaceReport, "scope" | "metric">,
): SpaceCacheSnapshot | undefined {
  try {
    const root = sweepConfigDir();
    const meta = lstatSync(root);
    if (!meta.isDirectory() || meta.isSymbolicLink() || checkPosixTrust(meta) !== null) {
      return undefined;
    }
    const raw = readFileSync(join(root, "space-cache.json"));
    if (raw.length > 256 * 1024) return undefined;
    const parsed = JSON.parse(raw.toString("utf8")) as SpaceCacheSnapshot;
    if (parsed.protocolVersion !== "1" || parsed.cacheVersion !== "1") return undefined;
    const salt = localCacheSalt(root);
    if (!salt) return undefined;
    const key = cacheKey(targetDir, report, salt);
    if (!key || key !== parsed.key) return undefined;
    if (!Array.isArray(parsed.categories) || parsed.categories.length !== 11) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort aggregate-only L4 snapshot write. The cache is explicitly allowed
 * by the read-only contract, but failures never fail the scan. Returns whether
 * a fresh snapshot was published.
 */
export function writeSpaceCacheSnapshot(targetDir: string, report: SpaceReport): boolean {
  let tmpPath: string | undefined;
  try {
    const root = sweepConfigDir();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const meta = lstatSync(root);
    if (!meta.isDirectory() || meta.isSymbolicLink() || checkPosixTrust(meta) !== null)
      return false;
    const salt = localCacheSalt(root);
    if (!salt) return false;
    const key = cacheKey(targetDir, report, salt);
    if (!key) return false;
    const payload = Buffer.from(`${JSON.stringify(cacheSnapshot(targetDir, report, key))}\n`);
    if (payload.length > 256 * 1024) return false;
    tmpPath = join(root, `.space-cache.${process.pid}.${randomUUID()}.tmp`);
    const fd = openSync(
      tmpPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
      0o600,
    );
    try {
      writeAll(fd, payload);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, join(root, "space-cache.json"));
    tmpPath = undefined;
    return true;
  } catch {
    return false;
  } finally {
    if (tmpPath !== undefined) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cache cleanup.
      }
    }
  }
}

function isVolumeRoot(targetDir: string): boolean {
  return resolve(targetDir) === resolve(sep);
}

export function inferSpaceScope(targetDir: string, explicit?: SpaceScope): SpaceScope {
  if (explicit) return explicit;
  const resolved = resolve(targetDir);
  if (resolved === resolve(homedir())) return "home";
  if (isVolumeRoot(resolved)) return "volume";
  return "path";
}

/**
 * Read-only aggregate walk over a Linux local filesystem tree. It reuses the
 * scanner's bounded concurrent traversal, inode loop protection, cross-device
 * descent hook, and balanced/low-memory resource profiles. The aggregation is
 * streaming: file paths are never retained in memory or written to the report.
 */
export async function scanSpace(
  targetDir: string,
  options: ScanSpaceOptions = {},
): Promise<SpaceReport> {
  const startedAt = performance.now();
  const metric = options.metric ?? "allocated";
  const scope = inferSpaceScope(targetDir, options.scope);
  const profile = options.resourceProfile ?? "balanced";
  const categories = emptyCategories();
  const hardlinks = new HardlinkTracker(SCAN_RESOURCE_PROFILES[profile].maxIdentities);
  const incomplete = new Set<SpaceIncompleteReason>();
  const exclusions = new Set<SpaceScopeExclusion>();
  const caveats = new Set<import("@kitsunekode/sweep-protocol").SpaceAccountingCaveat>();
  let scannedFiles = 0;
  let scannedNames = 0;
  let skippedFiles = 0;
  let permissionDeniedDirs = 0;
  let crossDeviceSkippedDirs = 0;
  let hardlinkDedupedInodes = 0;
  let scannedDirs = 0;
  let skippedDirs = 0;
  let queueCapHit = false;
  let rootDevice: bigint | undefined;

  try {
    rootDevice = lstatSync(targetDir, { bigint: true }).dev;
  } catch {
    rootDevice = undefined;
  }

  const mount = mountInfo(targetDir);
  if (!qualifiedLocalFilesystem(mount.fsType)) {
    throw new GuardrailError(
      `sweep space cannot qualify this mount for the fail-closed JavaScript engine: ${mount.fsType ?? "unknown filesystem"}`,
    );
  }

  const account = (
    rel: string,
    name: string,
    entryType: "file" | "directory" | "symlink" | "other",
  ) => {
    const categoryId = classifyName(rel, name);
    const category = categories.get(categoryId)!;
    scannedNames++;
    category.nameCount = checkedBytes(category.nameCount, 1);
    if (entryType === "file" || entryType === "symlink") {
      scannedFiles++;
      category.fileCount = checkedBytes(category.fileCount, 1);
    }

    let stat;
    try {
      stat = lstatSync(join(targetDir, rel), { bigint: true });
    } catch (error) {
      skippedFiles++;
      category.bytesKnown = false;
      const code = (error as NodeJS.ErrnoException).code;
      incomplete.add(
        code === "EACCES" || code === "EPERM" ? "permission_denied" : "unreadable_entries",
      );
      return;
    }

    const apparent = Number(stat.size);
    const allocated = stat.blocks !== undefined ? Number(stat.blocks) * 512 : apparent;
    category.apparentBytes = checkedBytes(category.apparentBytes, apparent);

    let countAllocated = true;
    if (entryType === "file" && stat.nlink > 1n && allocated > 0) {
      const outcome = hardlinks.recordMultiLink(stat.dev, stat.ino, allocated, stat.nlink);
      if (outcome === "duplicate") {
        countAllocated = false;
        hardlinkDedupedInodes++;
      } else if (outcome === "uncounted") {
        category.bytesKnown = false;
        incomplete.add("hardlink_dedup_cap");
      }
    }
    if (countAllocated) category.allocatedBytes = checkedBytes(category.allocatedBytes, allocated);
  };

  const scanConfig = { patterns: [], ignore: [], maxSizeGB: null, depth: -1 };
  try {
    const result = await scan(targetDir, scanConfig, false, {
      includeMetadataDirs: true,
      resourceProfile: profile,
      ...(options.signal ? { signal: options.signal } : {}),
      shouldDescend: (path) => {
        if (rootDevice === undefined) return true;
        try {
          const stat = lstatSync(path, { bigint: true });
          if (stat.dev !== rootDevice) {
            crossDeviceSkippedDirs++;
            exclusions.add("other_volumes_excluded");
            return false;
          }
        } catch {
          return false;
        }
        return true;
      },
      onDiscovered: (entry) => {
        const rel = relative(targetDir, entry.path);
        if (!rel) return;
        account(rel, entry.name, entry.entryType);
      },
      onDirectorySkipped: (_path, error) => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EACCES" || code === "EPERM") permissionDeniedDirs++;
      },
      onProgress: (progress) => {
        scannedDirs = progress.scannedDirs;
        skippedDirs = progress.skippedDirs;
        options.onProgress?.({
          scannedDirs,
          scannedFiles,
          skippedDirs,
          ...(progress.currentDir !== undefined ? { currentDir: progress.currentDir } : {}),
          categories: categoryProgress(categories),
        });
      },
    });
    scannedDirs = result.scannedDirs;
    skippedDirs = result.skippedDirs;
  } catch (error) {
    if (!(error instanceof ResourceLimitError)) throw error;
    queueCapHit = true;
    incomplete.add("queue_cap");
  }

  if (skippedDirs > 0) incomplete.add("unreadable_entries");
  if (hardlinks.isCapped()) incomplete.add("hardlink_dedup_cap");
  if (options.signal?.aborted) incomplete.add("cancelled");

  let volume: SpaceReport["volume"];
  try {
    const stats = statfsSync(targetDir);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    const usedBytes = Math.max(0, totalBytes - Number(stats.bfree) * Number(stats.bsize));
    const nonLocal =
      mount.fsType !== undefined &&
      (NON_LOCAL_FS_TYPES.has(mount.fsType) || mount.fsType.startsWith("fuse"));
    volume = {
      mountPoint: mount.mountPoint,
      ...(mount.fsType ? { fsType: mount.fsType } : {}),
      totalBytes,
      usedBytes,
      availableBytes,
      bytesBasis: "statvfs",
      accountingDomainComparable: !nonLocal,
    };
    if (nonLocal) {
      // Measurement is allowed, but the accounting domain is not comparable
      // enough for system residuals and actions stay absent by contract.
      caveats.add("non_local_filesystem");
    }
  } catch {
    volume = {
      mountPoint: isVolumeRoot(targetDir) ? targetDir : sep,
      bytesBasis: "unavailable",
      accountingDomainComparable: false,
    };
  }

  const complete =
    !queueCapHit &&
    skippedDirs === 0 &&
    skippedFiles === 0 &&
    !hardlinks.isCapped() &&
    options.signal?.aborted !== true;
  if (!complete && incomplete.size === 0) incomplete.add("unreadable_entries");

  const coverage: SpaceCoverage = {
    scannedDirs,
    scannedFiles,
    scannedNames,
    skippedDirs,
    skippedFiles,
    permissionDeniedDirs,
    crossDeviceSkippedDirs,
    hardlinkDedupedInodes,
    hardlinkDedupCapHit: hardlinks.isCapped(),
    cycleCapHit: false,
    complete,
    incompleteReasons: [...incomplete],
    scopeExclusions: [...exclusions],
    accountingCaveats: [...caveats],
  };

  const categoryValues: SpaceCategory[] = [...categories.values()].map((category) => {
    const definition = CATEGORY_DEFS[category.id];
    return {
      id: category.id,
      label: definition.label,
      ...(category.bytesKnown
        ? { allocatedBytes: category.allocatedBytes, apparentBytes: category.apparentBytes }
        : { apparentBytes: category.apparentBytes, unknownReason: "tcc_or_permission" as const }),
      fileCount: category.fileCount,
      nameCount: category.nameCount,
      bytesKnown: category.bytesKnown,
      actionability: "info_only",
      insight: definition.insight,
      subgroups: [],
    };
  });

  return {
    protocolVersion: "1",
    reportVersion: "1",
    readOnly: true,
    scope,
    targetDir,
    redacted: false,
    createdAt: new Date().toISOString(),
    elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    engine: "js",
    metric,
    cached: false,
    ...(volume ? { volume } : {}),
    coverage,
    categories: categoryValues,
    actions: [],
  };
}
