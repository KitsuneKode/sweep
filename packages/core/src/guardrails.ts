import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";

// ─── Blocked paths ────────────────────────────────────────────────────────────

/** VCS dirs - never delete artifacts inside these path segments. */
export const PROTECTED_VCS_DIR_NAMES = new Set([
  ".git",
  ".svn",
  ".hg",
  ".bzr",
  ".jj",
  ".sl",
  "_darcs",
  ".pijul",
]);

/**
 * Names that identify or configure a project, never build output. A pattern -
 * including one from an untrusted repository's `.sweeprc` - can match them,
 * but they classify as blocked so no policy or flag can select them.
 * Rust parity: `PROTECTED_PROJECT_NAMES` in `sweep-engine`.
 */
export const PROTECTED_PROJECT_NAMES: ReadonlySet<string> = new Set([
  "src",
  ".sweeprc",
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "bun.lock",
  "bun.lockb",
  "deno.json",
  "deno.jsonc",
  "deno.lock",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "pipfile",
  "pipfile.lock",
  "requirements.txt",
  "setup.py",
  "setup.cfg",
  "gemfile",
  "gemfile.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "mix.exs",
  "mix.lock",
  "pubspec.yaml",
  "pubspec.lock",
  "package.swift",
]);

/**
 * True for a protected project file (manifest, lockfile, `.sweeprc`, `src`) or
 * an env file (`.env`, `.env.local`, ...). Case-insensitive on every platform:
 * `Cargo.toml` and `cargo.toml` are both authored files.
 */
export function isProtectedProjectName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || PROTECTED_PROJECT_NAMES.has(lower);
}

/**
 * Paths that must never be the target directory.
 * Evaluated AFTER resolve() - these are canonical absolute paths.
 * Built once at module load (not per-call) for performance.
 */
/** macOS system trees two segments deep. Rust parity: `DARWIN_SYSTEM_ROOTS`. */
export const DARWIN_SYSTEM_ROOTS: readonly string[] = [
  "/private/etc",
  "/private/var",
  "/private/tmp",
  "/System/Library",
  "/System/Applications",
  "/System/Volumes",
  "/Library/Caches",
  "/Library/Application Support",
  "/Library/Developer",
  "/Library/Frameworks",
  "/Users/Shared",
  "/opt/homebrew",
];

/**
 * Unix OS trees whose entire subtrees are refused as scan targets.
 * `/usr`, `/var`, and `/run` stay exact-match in `BLOCKED_ROOTS` so `/var/www`,
 * `/var/tmp`, macOS `/var/folders`, `/usr/local/...`, `/run/media/...`, and
 * `/run/user/<uid>/gvfs/...` stay usable.
 * Rust parity: `UNIX_PREFIX_BLOCKED_ROOTS` in `sweep-engine`.
 */
export const UNIX_PREFIX_BLOCKED_ROOTS: readonly string[] = [
  "/etc",
  "/sys",
  "/proc",
  "/dev",
  "/boot",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
];

/**
 * Carve-outs under `UNIX_PREFIX_BLOCKED_ROOTS` where legitimate scratch builds
 * live (e.g. Linux `/dev/shm` tmpfs).
 * Rust parity: `UNIX_PREFIX_BLOCKED_EXCEPTIONS` in `sweep-engine`.
 */
export const UNIX_PREFIX_BLOCKED_EXCEPTIONS: readonly string[] = ["/dev/shm"];

/**
 * Directories at the root of a Windows drive that are exact-match scan
 * targets. `Windows` is also prefix-blocked: the directory itself stays in
 * the inode set, and everything under it is refused. `Users` is exact-match
 * only, so `C:\Users\<name>\Projects` stays scannable.
 * Rust parity: `WINDOWS_DRIVE_EXACT_ROOTS` in `sweep-engine`.
 */
export const WINDOWS_DRIVE_EXACT_ROOTS: readonly string[] = [
  "Windows",
  "Program Files",
  "Program Files (x86)",
  "Users",
  "ProgramData",
  "usr",
  "usr/local",
  "etc",
];

/**
 * Windows drive directories whose whole subtree is refused as a scan target.
 * Rust parity: `WINDOWS_DRIVE_PREFIX_ROOTS` in `sweep-engine`.
 */
export const WINDOWS_DRIVE_PREFIX_ROOTS: readonly string[] = ["Windows"];

/**
 * Strip DOS device (`\\.\`) and verbatim (`\\?\`, `\\?\UNC\`) prefixes,
 * including `/` variants, before lexical guardrail checks. `\\.\C:\Windows`
 * and `\\?\UNC\server\share` then compare as `C:\Windows` and
 * `\\server\share`. A no-op off Windows so a POSIX path is not rewritten.
 * Rust parity: `strip_verbatim_str` in `sweep-engine`.
 */
export function stripWindowsVerbatimPrefix(
  inputPath: string,
  isWindows = process.platform === "win32",
): string {
  if (!isWindows) return inputPath;
  // `\\?\UNC\` and `\\.\UNC\` become `\\server\share` (UNC case-insensitive).
  if (/^[\\/]{2}[?.][\\/]unc[\\/]/i.test(inputPath)) {
    return `\\\\${inputPath.slice(8)}`;
  }
  if (/^[\\/]{2}[?.][\\/]/.test(inputPath)) {
    return inputPath.slice(4);
  }
  return inputPath;
}

/** Collapse `.`, `..`, and repeated or trailing separators. `/` and `\` both split. */
function collapseSeparators(path: string): string[] {
  const segments: string[] = [];
  for (const part of path.split(/[\\/]/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return segments;
}

function rootParts(root: string): string[] {
  return root.toLowerCase().split("/");
}

function segmentsStartWith(segments: readonly string[], root: string): boolean {
  const parts = rootParts(root);
  return parts.length <= segments.length && parts.every((part, index) => segments[index] === part);
}

function segmentsEqual(segments: readonly string[], root: string): boolean {
  const parts = rootParts(root);
  return parts.length === segments.length && parts.every((part, index) => segments[index] === part);
}

/**
 * Lowercased path below a WSL drvfs mount `/mnt/<letter>`, or `null` when
 * `segments` is not that mount. The letter is one ASCII character so
 * `/mnt/data` and `/mnt/wsl` stay ordinary Linux paths. drvfs is
 * case-insensitive, so the relative segments are folded.
 */
export function wslDriveRelativeSegments(segments: readonly string[]): string[] | null {
  const mount = segments[0];
  const drive = segments[1];
  if (mount === undefined || drive === undefined) return null;
  if (mount.toLowerCase() !== "mnt") return null;
  if (!/^[a-z]$/i.test(drive)) return null;
  return segments.slice(2).map((segment) => segment.toLowerCase());
}

/**
 * True for a WSL mount of a Windows system root. `/mnt/<letter>/Windows` is
 * the whole tree. The drive root and the other protected Windows roots are
 * exact-match, so `/mnt/c/Users/<name>/Projects` stays scannable. Comparison
 * is case-insensitive and accepts either slash, trailing separators, and
 * `..` segments.
 */
export function isWslWindowsProtectedPath(path: string): boolean {
  if (!path.startsWith("/") && !path.startsWith("\\")) return false;
  const relative = wslDriveRelativeSegments(collapseSeparators(path));
  if (!relative) return false;
  // `/mnt/c` is two segments, so the depth rule would allow scanning the
  // whole Windows drive. The drive root is a protected root on Windows.
  if (relative.length === 0) return true;
  if (WINDOWS_DRIVE_PREFIX_ROOTS.some((root) => segmentsStartWith(relative, root))) return true;
  return WINDOWS_DRIVE_EXACT_ROOTS.some((root) => segmentsEqual(relative, root));
}

function isWindowsAbsolute(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/?]/.test(path);
}

/**
 * Lexical form of an absolute Windows path after device/verbatim prefixes
 * are removed: `\` separators, `.` and `..` collapsed, no trailing separator
 * except on a drive root (`C:\`) or UNC share (`\\server\share`).
 */
export function normalizeWindowsLexical(input: string): string {
  const unc = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(?:[\\/]([\s\S]*))?$/.exec(input);
  if (unc?.[1] && unc[2]) {
    const tail = collapseSeparators(unc[3] ?? "");
    const head = `\\\\${unc[1]}\\${unc[2]}`;
    return tail.length === 0 ? head : `${head}\\${tail.join("\\")}`;
  }
  const drive = /^([A-Za-z]:)[\\/]([\s\S]*)$/.exec(input);
  if (drive?.[1]) {
    const tail = collapseSeparators(drive[2] ?? "");
    return tail.length === 0 ? `${drive[1]}\\` : `${drive[1]}\\${tail.join("\\")}`;
  }
  return collapseSeparators(input).join("\\");
}

/** Strip device/verbatim prefixes, then lexically normalize, for guardrail comparison. */
export function normalizeWindowsGuardrailPath(input: string): string {
  return normalizeWindowsLexical(stripWindowsVerbatimPrefix(input, true));
}

/**
 * True when a Windows spelling is a protected drive root after device/verbatim
 * normalization. UNC paths are not Windows system roots. Case-insensitive.
 */
export function isWindowsProtectedSpelling(input: string): boolean {
  const normalized = normalizeWindowsGuardrailPath(input);
  const drive = /^([a-zA-Z]:)\\(.*)$/.exec(normalized);
  if (!drive) return false;
  const relative = drive[2] ?? "";
  if (relative.length === 0) return true;
  const segments = relative.split("\\").map((segment) => segment.toLowerCase());
  if (WINDOWS_DRIVE_PREFIX_ROOTS.some((root) => segmentsStartWith(segments, root))) return true;
  return WINDOWS_DRIVE_EXACT_ROOTS.some((root) => segmentsEqual(segments, root));
}

function guardrailComparablePath(path: string): string {
  const stripped = stripWindowsVerbatimPrefix(path);
  if (process.platform === "win32" && isWindowsAbsolute(stripped)) {
    return normalizeWindowsLexical(stripped);
  }
  return normalize(resolve(stripped));
}

function buildBlockedRoots(): Set<string> {
  const roots = new Set<string>([
    "/",
    "/home",
    "/usr",
    "/usr/local",
    "/etc",
    "/opt",
    "/var",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/boot",
    "/sys",
    "/proc",
    "/dev",
    "/run",
    "/tmp",
    homedir(),
  ]);

  if (process.platform === "darwin") {
    // One-segment roots (/System, /Library, /private, /Users) already fail the
    // depth rule; these two-segment system trees would otherwise pass it.
    for (const root of DARWIN_SYSTEM_ROOTS) roots.add(root);
  }

  if (process.platform === "win32") {
    for (const drive of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      const letter = `${drive}:\\`;
      roots.add(normalize(letter).toLowerCase());
      for (const relative of [...WINDOWS_DRIVE_EXACT_ROOTS, ...WINDOWS_DRIVE_PREFIX_ROOTS]) {
        const winRelative = relative.split("/").join("\\");
        roots.add(normalize(`${letter}${winRelative}`).toLowerCase());
      }
    }
  }

  return roots;
}

function buildPrefixBlockedRoots(): string[] {
  if (process.platform === "win32") {
    const roots: string[] = [];
    for (const drive of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      for (const relative of WINDOWS_DRIVE_PREFIX_ROOTS) {
        roots.push(normalize(`${drive}:\\${relative}`));
      }
    }
    return roots;
  }
  const roots = [...UNIX_PREFIX_BLOCKED_ROOTS];
  if (process.platform === "darwin") {
    roots.push("/private/etc");
  }
  return roots;
}

const BLOCKED_ROOTS = buildBlockedRoots();

// Case-insensitive filesystems (macOS APFS default, Windows NTFS) make
// /USERS/name the same directory as /Users/name - the blocked-root check must
// fold both sides or a case-variant spelling walks straight past it.
const CASE_FOLD_BLOCKED = process.platform === "win32" || process.platform === "darwin";
const BLOCKED_ROOTS_LOWER = new Set([...BLOCKED_ROOTS].map((root) => root.toLowerCase()));
const PREFIX_BLOCKED_ROOTS = buildPrefixBlockedRoots().map((root) =>
  CASE_FOLD_BLOCKED ? root.toLowerCase() : root,
);
const PREFIX_BLOCKED_EXCEPTIONS =
  process.platform === "win32"
    ? []
    : UNIX_PREFIX_BLOCKED_EXCEPTIONS.map((root) => (CASE_FOLD_BLOCKED ? root.toLowerCase() : root));

// ─── Error type ───────────────────────────────────────────────────────────────

export class GuardrailError extends Error {
  /** Maps to process.exit() code */
  readonly code: number;

  constructor(message: string, code = 2) {
    super(message);
    this.name = "GuardrailError";
    this.code = code;
  }
}

/** Removal may have begun, but no trusted report establishes the disk outcome. */
export class ApplyOutcomeUnknownError extends GuardrailError {
  readonly applyOutcome = "unknown" as const;
  constructor(message: string) {
    super(message, 4);
    this.name = "ApplyOutcomeUnknownError";
  }
}

export function isApplyOutcomeUnknownError(error: unknown): error is ApplyOutcomeUnknownError {
  return (
    error instanceof Error &&
    (error as Partial<ApplyOutcomeUnknownError>).applyOutcome === "unknown" &&
    error.name === "ApplyOutcomeUnknownError"
  );
}

/** A refusal with authoritative evidence that no removal began. Never infer
 * this from an empty progress set after a process crash or broken stream. */
export type ApplyRefusalCode =
  | "size_limit_exceeded"
  | "current_size_unavailable"
  | "apply_busy"
  | "resource_limit_exceeded"
  | "engine_unavailable"
  | "git_tracked"
  | "tracked_status_unknown"
  | "contains_git_repository";
export class ApplyRefusedError extends GuardrailError {
  readonly applyOutcome = "not_started" as const;
  constructor(
    message: string,
    readonly refusalCode: ApplyRefusalCode,
  ) {
    super(message);
    this.name = "ApplyRefusedError";
  }
}

// Structural check survives the separately bundled UI/core module boundary.
export function isApplyRefusedError(error: unknown): error is ApplyRefusedError {
  if (!(error instanceof Error)) return false;
  const value = error as Partial<ApplyRefusedError>;
  return (
    value.applyOutcome === "not_started" &&
    [
      "size_limit_exceeded",
      "current_size_unavailable",
      "apply_busy",
      "resource_limit_exceeded",
      "engine_unavailable",
      "git_tracked",
      "tracked_status_unknown",
      "contains_git_repository",
    ].includes(value.refusalCode ?? "")
  );
}

/** Keep errno useful without rendering arbitrary caller-controlled text. */
export function filesystemErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && /^E[A-Z0-9_]{1,31}$/.test(code) ? code : undefined;
}

// ─── Checks ───────────────────────────────────────────────────────────────────

/** Fresh identity checks also catch same-device bind aliases of a protected
 * root. Do not cache these across operations: mounts and directory identities
 * can change during a long-lived UI session. */
function aliasesProtectedRoot(resolved: string): boolean {
  let target;
  try {
    target = statSync(resolved, { bigint: true });
  } catch {
    return false;
  }
  if (!target.isDirectory() || target.ino === 0n) return false;
  for (const root of BLOCKED_ROOTS) {
    try {
      const protectedMeta = statSync(root, { bigint: true });
      if (target.dev === protectedMeta.dev && target.ino === protectedMeta.ino) return true;
    } catch {
      // Missing system directories are platform-dependent, not scan failures.
    }
  }
  return false;
}

/** Say what to do instead: a home folder is not a "system root" to its owner. */
function protectedPathHint(resolved: string): string {
  const home = normalize(homedir());
  if (resolved === home || (CASE_FOLD_BLOCKED && resolved.toLowerCase() === home.toLowerCase())) {
    return `  That is your home folder. Point sweep at the folder that holds your projects, e.g. \`sweep ${join("~", "Projects")}\`.`;
  }
  return `  sweep must be run inside a project directory, not at a system root.`;
}

function isPrefixBlocked(resolved: string): boolean {
  const candidate = CASE_FOLD_BLOCKED ? resolved.toLowerCase() : resolved;
  if (
    PREFIX_BLOCKED_EXCEPTIONS.some(
      (exception) => candidate === exception || candidate.startsWith(`${exception}${sep}`),
    )
  ) {
    return false;
  }
  return PREFIX_BLOCKED_ROOTS.some(
    (prefix) => candidate === prefix || candidate.startsWith(`${prefix}${sep}`),
  );
}

/** Blocked-root + depth policy on one already-resolved absolute path. */
function assertResolvedSafe(resolved: string): void {
  const isBlocked =
    BLOCKED_ROOTS.has(resolved) ||
    (CASE_FOLD_BLOCKED && BLOCKED_ROOTS_LOWER.has(resolved.toLowerCase())) ||
    isPrefixBlocked(resolved) ||
    (process.platform === "linux" && isWslWindowsProtectedPath(resolved)) ||
    aliasesProtectedRoot(resolved) ||
    pathHasProtectedVcsSegment(resolved);

  if (isBlocked) {
    throw new GuardrailError(
      `Refusing to operate on protected path: ${sanitizeTerminalText(resolved)}\n` +
        protectedPathHint(resolved),
    );
  }

  // Must be at least 2 path segments deep (e.g., /home/user → ok, /tmp → blocked)
  const { root } = parse(resolved);
  const relativeParts = pathSegmentsBelowRoot(resolved, root);
  if (relativeParts.length < 2) {
    throw new GuardrailError(
      `Path is too shallow to be a project directory: ${sanitizeTerminalText(resolved)}\n` +
        `  Expected at least 2 path segments below filesystem root.`,
    );
  }
}

/**
 * Assert that the target directory is safe to operate on.
 * Throws GuardrailError (exit code 2) if not.
 */
export function assertSafeCwd(targetPath: string): void {
  // Reject null bytes - can confuse C-level FS calls
  if (targetPath.includes("\x00")) {
    throw new GuardrailError(`Path contains null byte: ${JSON.stringify(targetPath)}`);
  }

  const resolved = guardrailComparablePath(targetPath);
  assertResolvedSafe(resolved);

  // A symlinked spelling can launder a forbidden root: `x -> /` passes the
  // lexical checks while scanning `/` - and once apply resolves it, every
  // path under `/` is legitimately "within root". When the target exists,
  // run the same checks on the canonical path too.
  try {
    const canonical = guardrailComparablePath(realpathSync(resolved));
    if (
      canonical !== resolved &&
      !(CASE_FOLD_BLOCKED && canonical.toLowerCase() === resolved.toLowerCase())
    ) {
      assertResolvedSafe(canonical);
    }
  } catch (err) {
    if (err instanceof GuardrailError) throw err;
    // Missing/dangling target - assertTargetDirectory reports it downstream.
  }
}

/**
 * Assert that the target exists and is a directory. Kept separate from
 * assertSafeCwd, which is pure safety policy - tests assert the safety of
 * hypothetical paths that need not exist. statSync follows symlinks: a
 * symlinked directory is a valid target, a dangling link reports as missing.
 * Throws GuardrailError (exit code 2) - a usage error, checked before scanning.
 */
export function assertTargetDirectory(targetPath: string): void {
  const resolved = resolve(targetPath);
  let stat;
  try {
    stat = statSync(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const shown = sanitizeTerminalText(resolved);
    if (code === "EACCES" || code === "EPERM") {
      throw new GuardrailError(`Permission denied reading directory: ${shown}`);
    }
    if (code === "ENOENT") throw new GuardrailError(`Directory does not exist (ENOENT): ${shown}`);
    if (code === "ENOTDIR")
      throw new GuardrailError(`A path component is not a directory (ENOTDIR): ${shown}`);
    if (code === "ELOOP")
      throw new GuardrailError(`Directory path contains a symlink loop (ELOOP): ${shown}`);
    throw new GuardrailError(
      `Cannot read directory${filesystemErrorCode(error) ? ` (${filesystemErrorCode(error)})` : ""}: ${shown}`,
    );
  }
  if (!stat.isDirectory()) {
    throw new GuardrailError(`Path is not a directory: ${sanitizeTerminalText(resolved)}`);
  }
}

/** Patterns are filenames, not essays - beyond this they only burn CPU. */
// 128 covers real-world artifact names/globs with headroom; longer patterns
// are mangled configs or hostile input, not intent (traversal-engine phase 1).
const MAX_PATTERN_LENGTH = 128;

/**
 * Assert that a pattern string is safe (won't escape the target directory).
 */
export function assertSafePattern(pattern: string): void {
  if (!pattern || pattern.trim().length === 0) {
    throw new GuardrailError("Pattern must not be empty.");
  }
  const shown = sanitizeTerminalText(pattern);
  if (pattern.length > MAX_PATTERN_LENGTH * 2 || Array.from(pattern).length > MAX_PATTERN_LENGTH) {
    throw new GuardrailError(
      `Pattern exceeds ${MAX_PATTERN_LENGTH} characters: "${shown.slice(0, 64)}…"`,
    );
  }
  if (pattern !== pattern.trim()) {
    throw new GuardrailError(`Pattern must not have leading or trailing whitespace: "${shown}"`);
  }
  if (pattern.includes("\x00")) {
    throw new GuardrailError(`Pattern contains null byte: ${JSON.stringify(pattern)}`);
  }
  if (pattern.startsWith("/")) {
    throw new GuardrailError(
      `Patterns must not start with /: "${shown}"\n` +
        `  Use directory names or glob patterns like "*.tsbuildinfo".`,
    );
  }
  if (pattern.includes("..")) {
    throw new GuardrailError(`Patterns must not contain ".." traversal: "${shown}"`);
  }
}

/**
 * Assert that the estimated total size is within the configured limit.
 * Requires --force-large to bypass (which must be combined with --yes).
 */
export function assertSizeLimit(
  estimatedBytes: number,
  maxSizeGB: number | null,
  forceLarge: boolean,
): void {
  if (
    !Number.isSafeInteger(estimatedBytes) ||
    estimatedBytes < 0 ||
    (maxSizeGB !== null &&
      (!Number.isFinite(maxSizeGB) ||
        maxSizeGB < 0 ||
        maxSizeGB > Number.MAX_SAFE_INTEGER / 1024 ** 3))
  )
    throw new GuardrailError(
      "Invalid size ceiling or byte total; cannot safely verify removal size",
    );
  if (maxSizeGB === null) return;
  const estimatedGB = estimatedBytes / 1024 ** 3;
  if (estimatedGB > maxSizeGB && !forceLarge) {
    throw new ApplyRefusedError(
      `Selection (${estimatedGB.toFixed(1)} GiB) exceeds the configured ${maxSizeGB} GiB limit. ` +
        `Reduce the queue, raise maxSizeGB in .sweeprc, or restart with --force-large --yes. Nothing removed.`,
      "size_limit_exceeded",
    );
  }
}

/**
 * Check if a filesystem entry is a symlink.
 * Uses lstatSync to avoid following the link.
 */
export function isSymlink(entryPath: string): boolean {
  try {
    return lstatSync(entryPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * True for symlinks and Windows junctions/reparse points that must not be recursed.
 */
export function isReparsePointOrSymlink(entryPath: string): boolean {
  try {
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) {
      return true;
    }
    if (process.platform === "win32" && stat.isDirectory()) {
      try {
        const parent = dirname(resolve(entryPath));
        const parentReal = realpathSync(parent).replace(/^\\\\\?\\/, "");
        const entryReal = realpathSync(entryPath).replace(/^\\\\\?\\/, "");
        const expectedReal = join(parentReal, basename(entryPath));
        return normalize(entryReal).toLowerCase() !== normalize(expectedReal).toLowerCase();
      } catch {
        return false;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/** Path segments below the filesystem root (platform-aware). */
export function pathSegmentsBelowRoot(resolved: string, parsedRoot: string): string[] {
  const tail = resolved.slice(parsedRoot.length);
  return tail.split(sep).filter(Boolean);
}

/** Whether `candidatePath` is the target root or a path inside it. */
export function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const root = normalize(resolve(rootPath));
  const candidate = normalize(resolve(candidatePath));
  if (candidate === root) {
    return true;
  }
  if (process.platform === "win32" && candidate.toLowerCase() === root.toLowerCase()) {
    return true;
  }
  const rel = relative(root, candidate);
  if (rel === "") {
    return true;
  }
  // Only an actual `..` first segment means escape - `..foo` is a legal
  // directory name that lives INSIDE the root and must not be refused.
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Resolved-path equality, case-folded where the filesystem is (macOS/Windows).
 * A case-variant spelling of the same directory must not slip past the
 * root-protection check on a case-insensitive volume.
 */
export function isSameResolvedPath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) {
    return true;
  }
  if (process.platform === "win32" || process.platform === "darwin") {
    return ra.toLowerCase() === rb.toLowerCase();
  }
  return false;
}

/**
 * A candidate path must reach the leaf it names. Reject spellings that
 * `normalize()` would rewrite (`.`, `..`, duplicate separators) and any
 * trailing separator: `lstat`/`symlink_metadata` on a path ending in a
 * separator follows a leaf symlink to a directory, so the delete-time
 * symlink check would never see the link itself. sweep-produced plans
 * always emit canonical spellings - a non-canonical path is forged or
 * corrupt input, never a real candidate.
 */
export function hasCanonicalPathSpelling(path: string): boolean {
  // Candidates are always absolute - a relative spelling resolves against
  // the caller's cwd, not the plan target. Rust parity: lexical_abs folds
  // the cwd in, so anything non-absolute fails there too.
  if (path.length === 0 || !isAbsolute(path) || normalize(path) !== path) return false;
  // normalize() preserves a trailing separator - reject it separately.
  const separators = process.platform === "win32" ? "/\\" : sep;
  const last = path[path.length - 1];
  return path.length === 1 || last === undefined || !separators.includes(last);
}

/**
 * True when a path resolves through a process-relative magic root
 * (`/proc/self`, `/proc/<pid>/cwd|root|fd`, `/dev/fd`, `/dev/std*`): such a
 * spelling means "wherever the applying process runs", so a forged plan can
 * carry `targetDir: /proc/self/cwd` + candidates `/proc/self/cwd/node_modules`
 * and delete inside the victim's cwd while every canonical check passes.
 * Legit plans never spell targets this way - scanners are invoked on real
 * directories - so the class is refused outright.
 */
export function pathUsesProcessRelativeRoot(candidatePath: string): boolean {
  if (process.platform === "win32") return false;
  const segments = normalize(candidatePath)
    .split(sep)
    .filter((segment) => segment.length > 0);
  const [first, second, third, fourth, fifth] = segments;
  if (
    first === "dev" &&
    (second === "fd" || second === "stdin" || second === "stdout" || second === "stderr")
  ) {
    return true;
  }
  if (first === "proc" && (second === "self" || second === "thread-self")) {
    return true;
  }
  if (
    first === "proc" &&
    second !== undefined &&
    /^\d+$/.test(second) &&
    (third === "cwd" ||
      third === "root" ||
      third === "fd" ||
      third === "fdinfo" ||
      (third === "task" &&
        fourth !== undefined &&
        /^\d+$/.test(fourth) &&
        (fifth === "cwd" || fifth === "root" || fifth === "fd" || fifth === "fdinfo")))
  ) {
    return true;
  }
  return false;
}

/** True when any path segment is a protected VCS metadata directory. */
export function pathHasProtectedVcsSegment(entryPath: string): boolean {
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  const segments = normalize(entryPath).split(sep);
  return segments.some((segment) =>
    PROTECTED_VCS_DIR_NAMES.has(insensitive ? segment.toLowerCase() : segment),
  );
}
