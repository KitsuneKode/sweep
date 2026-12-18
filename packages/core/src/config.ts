import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";
import {
  CONFIG_FIELDS,
  CONFIG_SCHEMA_KEY,
  MAX_CONFIG_LIST_ENTRIES,
  type ConfigFieldName,
  type ConfigFieldSpec,
  type SweepConfig,
} from "@kitsunekode/sweep-protocol";
import { globMatch } from "./glob-match.js";
import { assertSafePattern } from "./guardrails.js";

export class ConfigParseError extends Error {
  readonly code = 3;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigParseError";
  }
}

// The default pattern set lives in the curated catalog - only machine-created,
// ecosystem-canonical names ship enabled (node_modules, .next, target).
// Generic names like build/dist/out stay opt-in: they can hold authored files.
export { DEFAULT_PATTERN_SET, DEFAULT_PATTERNS } from "./catalog.js";
import { DEFAULT_PATTERNS } from "./catalog.js";

export const DEFAULT_CONFIG: SweepConfig = {
  patterns: DEFAULT_PATTERNS,
  // Trash dirs created by `sweep --trash` must never be re-selected -
  // they hold live restore data until the user purges them.
  ignore: [".sweep-trash-*"],
  maxSizeGB: null,
  depth: -1,
};

/** Starter `.sweeprc` scaffold written by `sweep init`. */
/**
 * What `sweep init` writes when it has nothing to add: real defaults, no
 * placeholders. A config is a set of decisions; an example pattern that
 * matches nothing is a decision nobody made.
 */
export const INIT_SWEEPRC_TEMPLATE = {
  patterns: [],
  ignore: [],
  maxSizeGB: null,
} as const;

export interface InitSweeprc {
  patterns: string[];
  ignore: string[];
  maxSizeGB: number | null;
}

/**
 * Which keys a config file may hold and what JSON type each must be. The
 * table lives in protocol so `config.schema.json` is generated from the same
 * source; `$schema` is the one extra key, accepted so editors can validate.
 */
function isKnownConfigKey(key: string): boolean {
  return key === CONFIG_SCHEMA_KEY || Object.hasOwn(CONFIG_FIELDS, key);
}

/** `$schema` is for editors; sweep only checks that it is a string. */
function schemaKeyError(obj: Record<string, unknown>): string | null {
  if (!Object.hasOwn(obj, CONFIG_SCHEMA_KEY)) return null;
  return typeof obj[CONFIG_SCHEMA_KEY] === "string"
    ? null
    : `"${CONFIG_SCHEMA_KEY}" must be a string`;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// ─── Config file reading ──────────────────────────────────────────────────────

/**
 * Config files are single-purpose JSON, so a sane bound is far below anything
 * legitimate. The lstat check keeps a hostile FIFO/device named `.sweeprc`
 * from blocking readFileSync forever or feeding an endless stream to JSON.parse.
 */
const MAX_CONFIG_BYTES = 1024 * 1024;

/** Throws a ConfigParseError when the path is not a bounded regular file. */
function assertReadableConfigFile(filePath: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigParseError(`Failed to read config at ${filePath}: ${msg}`, { cause: err });
  }
  if (!stat.isFile()) {
    throw new ConfigParseError(`Config at ${filePath} is not a regular file`);
  }
  if (stat.size > MAX_CONFIG_BYTES) {
    throw new ConfigParseError(
      `Config at ${filePath} exceeds ${MAX_CONFIG_BYTES / 1024} KB (${stat.size} bytes)`,
    );
  }
}

export type PosixTrustIssue = "other_user" | "world_writable" | "group_writable";

/**
 * Check POSIX ownership and write-permission bits for auto-discovered config
 * files and the sweep config directory. Windows is unchanged (returns null).
 *
 * - Always refuse entries owned by another user.
 * - Always refuse world-writable (o+w) entries.
 * - Allow group-writable (g+w) only when gid matches the user's primary
 *   group (process.getgid()), supporting user-private groups (umask 002).
 */
export function checkPosixTrust(
  stat: { uid: number; gid: number; mode: number },
  uid = process.getuid?.(),
  gid = process.getgid?.(),
): PosixTrustIssue | null {
  if (process.platform === "win32") return null;
  if (uid !== undefined && stat.uid !== uid) return "other_user";
  if ((stat.mode & 0o002) !== 0) return "world_writable";
  if ((stat.mode & 0o020) !== 0 && (gid === undefined || stat.gid !== gid)) {
    return "group_writable";
  }
  return null;
}

function configTrustErrorMessage(filePath: string, issue: PosixTrustIssue): string {
  if (issue === "other_user") {
    return `Automatically discovered config at ${filePath} is owned by another user; review it and use --config explicitly if trusted`;
  }
  if (issue === "world_writable") {
    return `Automatically discovered config at ${filePath} is world-writable; run \`chmod go-w\` on it, or review it and use --config explicitly if trusted`;
  }
  return `Automatically discovered config at ${filePath} is group-writable by another group; run \`chmod g-w\` on it, or review it and use --config explicitly if trusted`;
}

export type ConfigDirReasonKind = PosixTrustIssue | "symlink" | "not_directory" | "unreadable";

export type ConfigDirectoryValidationResult =
  | { ok: true; path: string; exists: boolean }
  | {
      ok: false;
      path: string;
      reasonKind: ConfigDirReasonKind;
      detail: string;
    };

function inspectConfigDirectory(dirPath: string): ConfigDirectoryValidationResult {
  const absPath = resolve(dirPath);
  let meta: Stats;
  try {
    meta = lstatSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, path: absPath, exists: false };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      path: absPath,
      reasonKind: "unreadable",
      detail: `Cannot inspect config directory ${absPath}: ${msg}`,
    };
  }
  if (meta.isSymbolicLink()) {
    return {
      ok: false,
      path: absPath,
      reasonKind: "symlink",
      detail: `Config directory ${absPath} is a symlink; replace it with a private directory (\`chmod 700 ${absPath}\`)`,
    };
  }
  if (!meta.isDirectory()) {
    return {
      ok: false,
      path: absPath,
      reasonKind: "not_directory",
      detail: `Config directory ${absPath} is not a directory; replace it with a private directory (\`chmod 700 ${absPath}\`)`,
    };
  }
  const trustIssue = checkPosixTrust(meta);
  if (trustIssue === "other_user") {
    return {
      ok: false,
      path: absPath,
      reasonKind: "other_user",
      detail: `Config directory ${absPath} is owned by another user; fix ownership or set SWEEP_CONFIG_DIR to a private directory you own (\`chmod 700 ${absPath}\`)`,
    };
  }
  if (trustIssue === "world_writable") {
    return {
      ok: false,
      path: absPath,
      reasonKind: "world_writable",
      detail: `Config directory ${absPath} is world-writable; run \`chmod 700 ${absPath}\` (or \`chmod go-w ${absPath}\`)`,
    };
  }
  if (trustIssue === "group_writable") {
    return {
      ok: false,
      path: absPath,
      reasonKind: "group_writable",
      detail: `Config directory ${absPath} is group-writable by another group; run \`chmod 700 ${absPath}\` (or \`chmod go-w ${absPath}\`)`,
    };
  }
  return { ok: true, path: absPath, exists: true };
}

/**
 * Validate the resolved sweep config directory (and its `journals` subdirectory
 * when present) using the same POSIX trust rule as apply sessions. A missing
 * directory is valid because apply creates it with mode 0700.
 */
export function validateSweepConfigDirectory(
  configDir: string = sweepConfigDir(),
): ConfigDirectoryValidationResult {
  const rootResult = inspectConfigDirectory(configDir);
  if (!rootResult.ok || !rootResult.exists) return rootResult;

  const journalsResult = inspectConfigDirectory(join(rootResult.path, "journals"));
  if (!journalsResult.ok) return journalsResult;
  return rootResult;
}

/** Pin the opened regular file and bound reads even if it grows after fstat. */
function readConfigText(filePath: string, requireOwned = false): string {
  assertReadableConfigFile(filePath);
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new ConfigParseError(`Config at ${filePath} is not a regular file`);
    if (requireOwned) {
      const trustIssue = checkPosixTrust(stat);
      if (trustIssue !== null) {
        throw new ConfigParseError(configTrustErrorMessage(filePath, trustIssue));
      }
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    while (true) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_CONFIG_BYTES + 1 - bytes));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) break;
      bytes += count;
      if (bytes > MAX_CONFIG_BYTES)
        throw new ConfigParseError(`Config at ${filePath} exceeds ${MAX_CONFIG_BYTES / 1024} KB`);
      chunks.push(chunk.subarray(0, count));
    }
    return Buffer.concat(chunks, bytes).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function readJsonConfig(filePath: string, requireOwned = false): Partial<SweepConfig> | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readConfigText(filePath, requireOwned);
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigParseError(`Config at ${filePath} must be a JSON object`);
    }
    for (const key of Object.keys(parsed)) {
      if (!isKnownConfigKey(key)) {
        throw new ConfigParseError(`Config at ${filePath} has unknown field "${key}"`);
      }
    }
    const schemaError = schemaKeyError(parsed as Record<string, unknown>);
    if (schemaError) throw new ConfigParseError(`Config at ${filePath}: ${schemaError}`);
    // `$schema` never reaches the merge: the returned layer holds config fields only.
    const { [CONFIG_SCHEMA_KEY]: _schema, ...fields } = parsed as Record<string, unknown>;
    return fields as Partial<SweepConfig>;
  } catch (err) {
    if (err instanceof ConfigParseError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigParseError(`Failed to parse config at ${filePath}: ${msg}`, { cause: err });
  }
}

let projectConfigStopDirForTest: string | undefined;

/**
 * @internal Test seam: stop ancestor `.sweeprc` discovery at `dir` so tests
 * under a temporary directory do not inherit an unrelated `.sweeprc` above TMPDIR.
 */
export function setProjectConfigStopDirForTest(dir?: string): void {
  projectConfigStopDirForTest = dir ? resolve(dir) : undefined;
}

/**
 * Walk up from startDir, looking for .sweeprc (JSON format, no extension).
 * Returns the first one found (closest to CWD wins), or null.
 */
export function findProjectConfigPath(startDir: string): string | null {
  let dir = resolve(startDir);
  const fsRoot = parse(dir).root;

  while (true) {
    const candidate = join(dir, ".sweeprc");
    if (existsSync(candidate)) {
      return candidate;
    }
    if (dir === fsRoot || (projectConfigStopDirForTest && dir === projectConfigStopDirForTest)) {
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break; // safety: already at root
    dir = parent;
  }
  return null;
}

function findProjectConfig(startDir: string): Partial<SweepConfig> | null {
  const configPath = findProjectConfigPath(startDir);
  if (!configPath) return null;
  return readJsonConfig(configPath, true);
}

export type ConfigValidationResult =
  | { ok: true; path: string }
  | { ok: false; path: string; detail: string };

/**
 * Validate a `.sweeprc` file without applying CLI overrides.
 * Checks JSON shape, known fields, and pattern safety via loadConfig.
 */
export function validateProjectConfigFile(
  configPath: string,
  cwd: string,
  { requireOwned = true }: { requireOwned?: boolean } = {},
): ConfigValidationResult {
  if (!existsSync(configPath)) {
    return { ok: false, path: configPath, detail: "file not found" };
  }

  let text: string;
  try {
    text = readConfigText(configPath, requireOwned);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, path: configPath, detail: msg };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, path: configPath, detail: `invalid JSON: ${msg}` };
  }

  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, path: configPath, detail: "config must be a JSON object" };
  }

  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!isKnownConfigKey(key)) {
      return { ok: false, path: configPath, detail: `unknown field "${key}"` };
    }
  }
  const schemaError = schemaKeyError(obj);
  if (schemaError) return { ok: false, path: configPath, detail: schemaError };

  for (const [field, spec] of Object.entries(CONFIG_FIELDS) as Array<
    [ConfigFieldName, ConfigFieldSpec]
  >) {
    const value = obj[field];
    if (value === undefined) continue;
    if (spec.kind === "string[]" && !isStringArray(value)) {
      return { ok: false, path: configPath, detail: `"${field}" must be a string array` };
    }
    if (spec.kind === "number" && typeof value !== "number" && !(spec.nullable && value === null)) {
      return { ok: false, path: configPath, detail: `"${field}" must be a number` };
    }
  }

  try {
    loadConfig(cwd, configPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, path: configPath, detail: msg };
  }

  return { ok: true, path: configPath };
}

const INIT_SWEEPRC_MODE = 0o644;

type WritableConfigTarget = { existed: false } | { existed: true; stat: Stats };

export interface ConfigTargetInspectOptions {
  lstat?: (path: string) => Pick<Stats, "isSymbolicLink" | "isFile" | "uid" | "mode">;
}

function inspectWritableConfigTarget(
  configPath: string,
  options: ConfigTargetInspectOptions = {},
): WritableConfigTarget {
  const lstat = options.lstat ?? lstatSync;
  // lstat before writing: a symlinked .sweeprc (possibly dangling) or a FIFO
  // must be refused before any open or rename touches it.
  try {
    const stat = lstat(configPath);
    if (stat.isSymbolicLink()) {
      throw new ConfigParseError(
        `${configPath} is a symlink and cannot be replaced by sweep. Remove it first.`,
      );
    }
    if (!stat.isFile()) {
      throw new ConfigParseError(
        `${configPath} is not a regular file and cannot be replaced by sweep`,
      );
    }
    if (process.platform !== "win32" && process.getuid && stat.uid !== process.getuid()) {
      throw new ConfigParseError(
        `${configPath} is owned by another user and cannot be replaced by sweep`,
      );
    }
    return { existed: true, stat: stat as Stats };
  } catch (err) {
    if (err instanceof ConfigParseError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return { existed: false };
  }
}

/**
 * Pre-scan check for `sweep init`: refuses symlinks, non-regular files, and
 * other-owner targets before waiting on a scan.
 */
export function checkInitSweeprcTarget(
  configPath: string,
  force = false,
  options?: ConfigTargetInspectOptions,
): "missing" | "exists" | "overwrite" {
  const target = inspectWritableConfigTarget(configPath, options);
  if (!target.existed) return "missing";
  return force ? "overwrite" : "exists";
}

function syncParentDirectoryBestEffort(filePath: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dirname(filePath), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === "EINVAL" ||
      code === "ENOTSUP" ||
      code === "EOPNOTSUPP" ||
      code === "EROFS" ||
      code === "EACCES"
    ) {
      return;
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on read-only directory descriptor.
      }
    }
  }
}

function writeExclusiveFile(filePath: string, payload: string, mode: number): void {
  const fd = openSync(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  let writtenOk = false;
  try {
    const data = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < data.length) {
      const count = writeSync(fd, data, offset, data.length - offset);
      if (count === 0) {
        throw new ConfigParseError(`Short write while saving config at ${filePath}`);
      }
      offset += count;
    }
    if (process.platform !== "win32") {
      try {
        fsyncSync(fd);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") {
          throw err;
        }
      }
    }
    writtenOk = true;
  } finally {
    closeSync(fd);
    if (!writtenOk) {
      try {
        unlinkSync(filePath);
      } catch {
        // Best-effort cleanup of a partial newly created file.
      }
    }
  }
}

// O_EXCL + O_NOFOLLOW on the temp path: a planted `.sweeprc.tmp-*` symlink
// fails EEXIST instead of being written through. Retried suffixes keep a stray
// leftover tmp file from wedging the write.
function writeExclusiveTempFile(configPath: string, payload: string, mode: number): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidatePath = `${configPath}.tmp-${process.pid}-${attempt}`;
    try {
      writeExclusiveFile(candidatePath, payload, mode);
      return candidatePath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new ConfigParseError(`could not create a temp file next to ${configPath}`);
}

function replaceConfigViaTemp(
  configPath: string,
  payload: string,
  mode: number,
  beforeRename?: () => void,
): void {
  const tmpPath = writeExclusiveTempFile(configPath, payload, mode);
  try {
    beforeRename?.();
    renameSync(tmpPath, configPath);
    syncParentDirectoryBestEffort(configPath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Already renamed - nothing to clean.
    }
  }
}

export function writeInitSweeprc(
  configPath: string,
  force = false,
  contents: InitSweeprc = { ...INIT_SWEEPRC_TEMPLATE, patterns: [], ignore: [] },
): "created" | "exists" {
  const target = inspectWritableConfigTarget(configPath);
  if (target.existed && !force) return "exists";

  const payload = `${JSON.stringify(contents, null, 2)}\n`;
  if (!target.existed) {
    try {
      writeExclusiveFile(configPath, payload, INIT_SWEEPRC_MODE);
      syncParentDirectoryBestEffort(configPath);
      return "created";
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      inspectWritableConfigTarget(configPath);
      if (!force) return "exists";
    }
  }

  replaceConfigViaTemp(configPath, payload, INIT_SWEEPRC_MODE, () => {
    inspectWritableConfigTarget(configPath);
  });
  return "created";
}

/**
 * What the TUI pattern pane writes into a project `.sweeprc`: the delta from
 * built-in defaults, not the whole resolved config. Extra (opt-in + custom)
 * patterns go under `patterns`; defaults the user switched off go under
 * `disabledPatterns`. Scalar fields are left to `sweep init` - the pane only
 * owns the pattern list it edited.
 */
export interface ProjectSweeprcDelta {
  patterns: string[];
  disabledPatterns: string[];
}

/** Bounded, no-follow content revision for an explicit pattern-save review. */
export function projectSweeprcRevision(configPath: string): string | null {
  try {
    return createHash("sha256").update(readConfigText(configPath)).digest("hex");
  } catch (error) {
    const cause = error instanceof ConfigParseError ? error.cause : error;
    if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Write a project `.sweeprc` holding the pattern delta.
 *
 * Safety contract - same as writeInitSweeprc, plus no-clobber by default:
 * - refuses to write through a symlink (dangling included),
 * - returns "exists" unless `force` is passed (the TUI asks first),
 * - prepares a complete sibling file, then installs it exclusively for new
 *   files or renames it over an explicitly reviewed existing file,
 * - checks content revisions before updating; this detects stale reviews,
 *   but does not lock out unrelated editors racing the final rename,
 * - read-modify-write on overwrite: the pane only owns `patterns` and
 *   `disabledPatterns`, so an existing file's other keys (`ignore`,
 *   `maxSizeGB`, `depth`, `$schema`) are preserved verbatim instead of
 *   silently reverting to defaults. The parser rejects any other key, so a
 *   file holding one fails on the next load exactly as it did before the
 *   save. An unparseable existing file refuses to be clobbered - nothing
 *   silently resets a guardrail.
 * - a new file inherits the nearest ancestor project's config fields but
 *   not its `$schema`: a relative schema path is only right where it was
 *   written, so the new file gets none.
 */
export function writeProjectSweeprc(
  configPath: string,
  delta: ProjectSweeprcDelta,
  force = false,
  expectedRevision?: string,
): "created" | "exists" | "updated" {
  const target = inspectWritableConfigTarget(configPath);
  const existed = target.existed;
  // On update, write with mode 0644 (matching init) unless the existing file
  // is stricter (e.g. 0600 or 0640), so a 0666/0664 file is tightened on save.
  const mode = target.existed ? (target.stat.mode & INIT_SWEEPRC_MODE) | 0o600 : 0o600;
  if (existed && !force) return "exists";

  // Start from whatever the existing file holds so overwrite only ever
  // replaces the two fields the pattern editor owns.
  if (!existed && expectedRevision !== undefined)
    throw new ConfigParseError(".sweeprc changed since review. Review the pattern save again.");
  const doc: Record<string, unknown> = {};
  let originalRevision: string | null = null;
  if (existed) {
    let raw: unknown;
    try {
      const text = readConfigText(configPath);
      originalRevision = createHash("sha256").update(text).digest("hex");
      raw = JSON.parse(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ConfigParseError(
        `Refusing to overwrite ${configPath}: existing config is not parseable (${msg})`,
        { cause: err },
      );
    }
    if (expectedRevision !== undefined && originalRevision !== expectedRevision)
      throw new ConfigParseError(".sweeprc changed since review. Review the pattern save again.");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ConfigParseError(
        `Refusing to overwrite ${configPath}: existing config must be a JSON object`,
      );
    }
    Object.assign(doc, raw);
  } else {
    // A new nearest-project config shadows the ancestor project layer.
    // Carry its fields forward so saving patterns cannot silently drop
    // inherited ignores, depth or a byte ceiling on the next invocation.
    Object.assign(doc, findProjectConfig(dirname(configPath)) ?? {});
  }

  // Delta fields: absent means "use defaults", so an empty edited set removes
  // the key entirely rather than persisting a misleading empty array.
  const patterns = [...new Set(delta.patterns)].sort();
  const disabledPatterns = [...new Set(delta.disabledPatterns)].sort();
  if (patterns.length > 0) {
    doc.patterns = patterns;
  } else {
    delete doc.patterns;
  }
  if (disabledPatterns.length > 0) {
    doc.disabledPatterns = disabledPatterns;
  } else {
    delete doc.disabledPatterns;
  }

  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  if (existed) {
    replaceConfigViaTemp(configPath, payload, mode, () => {
      inspectWritableConfigTarget(configPath);
      if (projectSweeprcRevision(configPath) !== originalRevision) {
        throw new ConfigParseError(".sweeprc changed while saving. Review the pattern save again.");
      }
    });
    return "updated";
  }

  const tmpPath = writeExclusiveTempFile(configPath, payload, mode);
  try {
    // Installing a complete file must not replace one created since the
    // initial existence check. Hard-link publication is atomic and exclusive.
    try {
      linkSync(tmpPath, configPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw new ConfigParseError(
        "Cannot create .sweeprc exclusively on this filesystem. Run `sweep init` or create .sweeprc containing `{}` in your editor, then save patterns again.",
        { cause: error },
      );
    }
    syncParentDirectoryBestEffort(configPath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Already cleaned.
    }
  }
  return "created";
}

/**
 * Platform-resolved sweep config dir: $XDG_CONFIG_HOME/sweep,
 * %APPDATA%/sweep on Windows, else ~/.config/sweep.
 * `SWEEP_CONFIG_DIR` overrides everything - used by tests and dev runs so
 * they never touch the user's real config/history files.
 */
export function sweepConfigDir(): string {
  if (process.env.SWEEP_CONFIG_DIR) return process.env.SWEEP_CONFIG_DIR;
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && process.env.APPDATA
      ? process.env.APPDATA
      : join(homedir(), ".config"));
  return join(base, "sweep");
}

function getGlobalConfig(): Partial<SweepConfig> | null {
  return readJsonConfig(join(sweepConfigDir(), "config.json"), true);
}

// ─── Merge helpers ────────────────────────────────────────────────────────────

/** Concatenate and deduplicate string arrays, skipping undefined layers */
function mergeStringArrays(...sources: Array<string[] | undefined>): string[] {
  const all = sources.flatMap((s) => s ?? []);
  return [...new Set(all)];
}

/**
 * Config JSON is untyped - `{"patterns": {"x": 1}}` or `"patterns":
 * "node_modules"` must not reach flatMap/assertSafePattern and crash as a
 * TypeError (wrong exit taxonomy) or silently warp scan scope. Field type
 * errors are config-parse errors.
 */
function checkedStringArray(value: unknown, field: string, source: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ConfigParseError(`"${field}" in ${source} must be an array of strings`);
  }
  return value;
}

function subtractPatterns(patterns: string[], disabled: string[]): string[] {
  if (disabled.length === 0) return patterns;
  const disabledSet = new Set(disabled);
  return patterns.filter((pattern) => !disabledSet.has(pattern));
}

// ─── Ignore matching ──────────────────────────────────────────────────────────

/** Per-entry ignore check produced by compileIgnoreMatcher (targetDir pre-resolved). */
export type IgnoreMatcher = (entryPath: string, entryName: string) => boolean;

/**
 * Compile ignore patterns once per scan so the hot walk path avoids
 * re-resolving targetDir and re-scanning pattern strings for every entry.
 *
 * Returns null when there are no ignore rules - callers skip the check entirely.
 */
export function compileIgnoreMatcher(targetDir: string, ignore: string[]): IgnoreMatcher | null {
  if (ignore.length === 0) return null;

  const root = resolve(targetDir);
  const isCaseInsensitive = process.platform === "darwin" || process.platform === "win32";
  const exactNames = new Set<string>();
  const nameGlobs: string[] = [];
  const pathPrefixes: string[] = [];
  const pathGlobs: string[] = [];

  for (const raw of ignore) {
    const pattern = raw.replace(/\/+$/, "");
    if (pattern.length === 0) continue;
    const key = isCaseInsensitive ? pattern.toLowerCase() : pattern;
    if (pattern.includes("*") || pattern.includes("?")) {
      // `*`/`?` globs go through the linear matcher - same matching the scan
      // patterns use, so `?` means "one char" identically on both paths.
      if (pattern.includes("/")) {
        pathGlobs.push(key);
      } else {
        nameGlobs.push(key);
      }
    } else if (pattern.includes("/")) {
      pathPrefixes.push(key);
    } else {
      exactNames.add(key);
    }
  }

  return (entryPath, entryName) => {
    const nameKey = isCaseInsensitive ? entryName.toLowerCase() : entryName;
    if (exactNames.has(nameKey)) return true;
    if (nameGlobs.some((glob) => globMatch(glob, nameKey))) return true;
    if (pathPrefixes.length === 0 && pathGlobs.length === 0) return false;

    let rel = relative(root, entryPath).replace(/\\/g, "/");
    if (isCaseInsensitive) rel = rel.toLowerCase();

    for (const prefix of pathPrefixes) {
      if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
    }
    return pathGlobs.some((glob) => globMatch(glob, rel));
  };
}

/**
 * Returns true when a matched artifact should be skipped.
 *
 * Delegates to compileIgnoreMatcher() so the two implementations cannot drift;
 * note the compiled matcher normalizes trailing slashes, so `ignore: ["dist/"]`
 * also skips a top-level `dist` entry (the pre-compiled form did not).
 */
export function isIgnoredEntry(
  targetDir: string,
  entryPath: string,
  entryName: string,
  ignore: string[],
): boolean {
  const match = compileIgnoreMatcher(targetDir, ignore);
  return match ? match(entryPath, entryName) : false;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Load and merge config from all layers.
 *
 * Priority (highest → lowest for scalars): CLI > explicit config path > project
 * `.sweeprc` > global config > built-in defaults.
 *
 * `patterns` and `ignore` merge across all layers (deduped).
 * `disabledPatterns` merges global → project → CLI, then subtracts from patterns.
 */
export function loadConfig(
  cwd: string,
  explicitConfigPath?: string,
  cliOverrides: Partial<SweepConfig> = {},
  onWarning?: (message: string) => void,
): SweepConfig {
  const global = getGlobalConfig() ?? {};

  let project: Partial<SweepConfig> = {};
  if (explicitConfigPath) {
    // An explicit --config that does not resolve is a typo, not a request for
    // defaults - fail loudly (exit 3) instead of scanning with nothing.
    const resolvedPath = resolve(explicitConfigPath);
    if (!existsSync(resolvedPath)) {
      throw new ConfigParseError(`Config file not found: ${resolvedPath}`);
    }
    // An explicit file replaces the discovered-project layer entirely; fields
    // it omits still inherit from global config and built-in defaults.
    project = readJsonConfig(resolvedPath) ?? {};
  } else {
    project = findProjectConfig(cwd) ?? {};
  }

  const disabledPatterns = mergeStringArrays(
    checkedStringArray(global.disabledPatterns, "disabledPatterns", "global config"),
    checkedStringArray(project.disabledPatterns, "disabledPatterns", "project config"),
    checkedStringArray(cliOverrides.disabledPatterns, "disabledPatterns", "CLI flags"),
  );

  const patterns = subtractPatterns(
    mergeStringArrays(
      DEFAULT_CONFIG.patterns,
      checkedStringArray(global.patterns, "patterns", "global config"),
      checkedStringArray(project.patterns, "patterns", "project config"),
      checkedStringArray(cliOverrides.patterns, "patterns", "CLI flags"),
    ),
    disabledPatterns,
  );

  const ignore = mergeStringArrays(
    DEFAULT_CONFIG.ignore,
    checkedStringArray(global.ignore, "ignore", "global config"),
    checkedStringArray(project.ignore, "ignore", "project config"),
    checkedStringArray(cliOverrides.ignore, "ignore", "CLI flags"),
  );

  // A hostile or hand-mangled config could carry thousands of patterns; each
  // compiles to a regex tested against every walked entry.
  const MAX_MERGED_PATTERNS = MAX_CONFIG_LIST_ENTRIES;
  for (const [field, list] of [
    ["patterns", patterns],
    ["ignore", ignore],
    ["disabledPatterns", disabledPatterns],
  ] as const) {
    if (list.length > MAX_MERGED_PATTERNS) {
      throw new ConfigParseError(
        `"${field}" has ${list.length} entries (max ${MAX_MERGED_PATTERNS})`,
      );
    }
  }
  for (const p of patterns) assertSafePattern(p);
  for (const p of ignore) assertSafePattern(p);
  for (const p of disabledPatterns) assertSafePattern(p);

  // Presence, not nullish coalescing: null deliberately disables a byte cap.
  const maxSizeGB =
    cliOverrides.maxSizeGB !== undefined
      ? cliOverrides.maxSizeGB
      : project.maxSizeGB !== undefined
        ? project.maxSizeGB
        : global.maxSizeGB !== undefined
          ? global.maxSizeGB
          : DEFAULT_CONFIG.maxSizeGB;
  const depth = cliOverrides.depth ?? project.depth ?? global.depth ?? DEFAULT_CONFIG.depth;

  if (
    cliOverrides.maxSizeGB === undefined &&
    project.maxSizeGB === null &&
    typeof global.maxSizeGB === "number"
  ) {
    onWarning?.(
      `project config disables the global ${global.maxSizeGB} GiB deletion ceiling; review this policy before applying`,
    );
  }

  // Scalars come from hand-edited config files - validate rather than letting
  // NaN-adjacent or negative values silently warp scan/delete behavior.
  if (
    maxSizeGB !== null &&
    (!Number.isFinite(maxSizeGB) ||
      maxSizeGB < 0 ||
      maxSizeGB > Number.MAX_SAFE_INTEGER / 1024 ** 3)
  ) {
    throw new ConfigParseError(
      `"maxSizeGB" must be null or a non-negative safe byte ceiling in GiB (got ${maxSizeGB})`,
    );
  }
  if (!Number.isInteger(depth) || depth < -1) {
    throw new ConfigParseError(`"depth" must be -1 or a non-negative integer (got ${depth})`);
  }

  return {
    patterns,
    ignore,
    maxSizeGB,
    depth,
    ...(disabledPatterns.length > 0 ? { disabledPatterns } : {}),
  };
}

/**
 * Rebuild scan config after a UI rescan. UI pattern toggles are authoritative;
 * scalar fields and ignore rules are preserved from the active scan config.
 */
export function buildRescanConfig(
  current: SweepConfig,
  ui: { disabledPatterns: string[]; extraPatterns: string[] },
): SweepConfig {
  const disabledSet = new Set(ui.disabledPatterns);
  const enabledCatalog = DEFAULT_PATTERNS.filter((pattern) => !disabledSet.has(pattern));
  // Custom patterns can be toggled off in the editor too - a disabled extra
  // must not silently keep matching.
  const enabledExtras = ui.extraPatterns.filter((pattern) => !disabledSet.has(pattern));
  const patterns = [...new Set([...enabledCatalog, ...enabledExtras])];

  for (const pattern of patterns) assertSafePattern(pattern);
  for (const pattern of ui.disabledPatterns) assertSafePattern(pattern);

  return {
    patterns,
    ignore: current.ignore,
    maxSizeGB: current.maxSizeGB,
    depth: current.depth,
    ...(ui.disabledPatterns.length > 0 ? { disabledPatterns: ui.disabledPatterns } : {}),
  };
}
