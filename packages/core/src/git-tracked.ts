import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { mapPool } from "./async-pool.js";
import { lookupExecutable } from "./executable-lookup.js";
import { isReparsePointOrSymlink } from "./guardrails.js";
import { acquireRustEngine, probeRustEngine, readRustEngineCapabilities } from "./rust-engine.js";

/**
 * Build output is never committed. A candidate that contains (or is) a file
 * git tracks holds authored work, whatever its name - so it is not sweep's to
 * remove.
 *
 * 1. Git is the source of truth: when an absolute `git` executable is on
 *    `PATH`, every enclosing repository (including the candidate directory
 *    itself when it holds `.git`) is verified with `git rev-parse --show-toplevel`
 *    and queried once via a sanitized `git ls-files -z --cached --full-name`
 *    invocation (all inherited `GIT_*` variables dropped, network protocols and
 *    hooks disabled, `core.fsmonitor=false`, `LC_ALL=C`). Candidates are matched
 *    locally using the repository's own folding rules (`core.ignorecase`,
 *    `core.precomposeunicode` / macOS NFC). Any mismatch, error, timeout, or
 *    parse problem marks every candidate in that repository `unknown`.
 * 2. The native index reader (via `sweep-engine tracked --status`) is used
 *    only when `git` is unavailable, and its answer counts only when the
 *    repository validates (gitdir, common config + `extensions.objectFormat`,
 *    readable regular `HEAD`, verified index checksum for that exact hash
 *    length) with a non-empty index; any validation failure or empty native
 *    result is `unknown`.
 * 3. Every enclosing repository up to the filesystem root is checked, and
 *    real directory candidates are walked with a bounded non-symlink-following
 *    search for any `.git` entry inside them (`containsGitRepo`; hitting a
 *    bound or unreadable directory marks the candidate `unknown`).
 */

let emptyHooksDir: string | undefined;

/** Empty directory passed to `-c core.hooksPath=...` so repo/global hooks never run. */
export function emptyGitHooksDir(): string {
  if (emptyHooksDir && existsSync(emptyHooksDir)) return emptyHooksDir;
  emptyHooksDir = mkdtempSync(join(tmpdir(), "sweep-no-hooks-"));
  process.once("exit", () => {
    if (!emptyHooksDir) return;
    try {
      rmSync(emptyHooksDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error on exit.
    }
  });
  return emptyHooksDir;
}

/** Static hardened git flags (combine with `gitSafeArgs()` for the hooks override). */
export const GIT_ARGS = [
  "--no-pager",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.file.allow=never",
  "-c",
  "protocol.git.allow=never",
  "-c",
  "protocol.ssh.allow=never",
  "-c",
  "protocol.http.allow=never",
  "-c",
  "protocol.https.allow=never",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
];

/** Hardened git CLI flags including `-c core.hooksPath=...` without relying on a writable tmpdir on Unix. */
export function gitSafeArgs(): string[] {
  const hooksPath = process.platform === "win32" ? emptyGitHooksDir() : "/dev/null";
  return [...GIT_ARGS, "-c", `core.hooksPath=${hooksPath}`];
}

/**
 * Hardened environment for git subprocesses:
 * - Drops all inherited `GIT_*` overrides (`GIT_DIR`, `GIT_WORK_TREE`,
 *   `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`,
 *   `GIT_COMMON_DIR`, `GIT_CEILING_DIRECTORIES`, `GIT_CONFIG_*`, etc.) so
 *   parent environment state cannot redirect or alter git queries.
 * - Forces C locale and disables lazy fetches, replace objects, prompts, and
 *   optional locks.
 */
export function gitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (/^git_/i.test(key)) continue;
    clean[key] = value;
  }
  clean.LC_ALL = "C";
  clean.LANG = "C";
  clean.LANGUAGE = "C";
  clean.GIT_OPTIONAL_LOCKS = "0";
  // Pathspecs are paths, never globs: a folder named `*` must not match all.
  clean.GIT_LITERAL_PATHSPECS = "1";
  clean.GIT_TERMINAL_PROMPT = "0";
  clean.GIT_NO_LAZY_FETCH = "1";
  clean.GIT_NO_REPLACE_OBJECTS = "1";
  return clean;
}

export const GIT_ENV: NodeJS.ProcessEnv = gitEnv();

const TIMEOUT_MS = 10_000;
const MAX_GIT_STDOUT_BYTES = 256 * 1024 * 1024;
// Limit the unfinished record carried between stdout chunks per worker.
const MAX_GIT_PATH_CHARS = 64 * 1024;
const MAX_GIT_META_BYTES = 4 * 1024 * 1024;
const MAX_NESTED_GIT_DIRS = 100_000;
const MAX_NESTED_GIT_ENTRIES = 1_000_000;
const MAX_NESTED_GIT_DEPTH = 128;
const IS_MACOS = process.platform === "darwin";
const IS_WINDOWS = process.platform === "win32";
const CASE_INSENSITIVE_DOT_GIT = IS_MACOS || IS_WINDOWS;
const GIT_QUERY_CONCURRENCY = Math.min(16, Math.max(4, availableParallelism()));

function isRealDirectory(path: string): { isDir: boolean; permissionDenied: boolean } {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { isDir: false, permissionDenied: false };
    }
    if (IS_WINDOWS && isReparsePointOrSymlink(path)) {
      return { isDir: false, permissionDenied: false };
    }
    return { isDir: true, permissionDenied: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { isDir: false, permissionDenied: code === "EACCES" || code === "EPERM" };
  }
}

function hasDotGit(dir: string): boolean {
  try {
    lstatSync(join(dir, ".git"));
    return true;
  } catch {
    return false;
  }
}

function isDotGitName(name: string): boolean {
  return CASE_INSENSITIVE_DOT_GIT ? name.toLowerCase() === ".git" : name === ".git";
}

export type NestedGitCheckStatus = "found" | "not_found" | "unknown";

export interface NestedGitLimits {
  maxDirs: number;
  maxEntries: number;
  maxDepth: number;
}

/**
 * Bounded non-symlink-following search for any `.git` entry inside a directory
 * candidate. Hitting any bound or an unreadable subdirectory returns `unknown`
 * so callers fail closed instead of assuming no repository exists inside.
 */
export function scanCandidateForDotGit(
  candidate: string,
  limits: NestedGitLimits = {
    maxDirs: MAX_NESTED_GIT_DIRS,
    maxEntries: MAX_NESTED_GIT_ENTRIES,
    maxDepth: MAX_NESTED_GIT_DEPTH,
  },
): NestedGitCheckStatus {
  const rootCheck = isRealDirectory(candidate);
  if (rootCheck.permissionDenied) return "unknown";
  if (!rootCheck.isDir) return "not_found";

  const stack: Array<{ dir: string; depth: number }> = [{ dir: candidate, depth: 0 }];
  let visitedDirs = 0;
  let visitedEntries = 0;
  let sawError = false;

  while (stack.length > 0) {
    const current = stack.pop()!;
    visitedDirs++;
    if (visitedDirs > limits.maxDirs) return "unknown";

    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      sawError = true;
      continue;
    }

    for (const entry of entries) {
      visitedEntries++;
      if (visitedEntries > limits.maxEntries) return "unknown";
      if (isDotGitName(entry.name)) return "found";
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const childPath = join(current.dir, entry.name);
      if (IS_WINDOWS && isReparsePointOrSymlink(childPath)) continue;
      if (current.depth >= limits.maxDepth) return "unknown";
      if (visitedDirs + stack.length >= limits.maxDirs) return "unknown";
      stack.push({ dir: childPath, depth: current.depth + 1 });
    }
  }

  return sawError ? "unknown" : "not_found";
}

/**
 * Every enclosing ancestor holding `.git` (directory, gitfile, or symlink),
 * nearest first up to the filesystem root.
 */
function findEnclosingRepoRoots(
  start: string,
  cache: Map<string, readonly string[]>,
): readonly string[] {
  const chain: string[] = [];
  let dir = start;
  let inherited: readonly string[] = [];
  for (;;) {
    const cached = cache.get(dir);
    if (cached !== undefined) {
      inherited = cached;
      break;
    }
    chain.push(dir);
    const parent = dirname(dir);
    if (parent === dir) {
      inherited = [];
      break;
    }
    dir = parent;
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const ancestor = chain[i]!;
    if (hasDotGit(ancestor)) {
      inherited = [ancestor, ...inherited];
    }
    cache.set(ancestor, inherited);
  }
  return inherited;
}

export interface GitTrackedResult {
  /** Paths confirmed to be, or contain, git-tracked files. */
  tracked: Set<string>;
  /** Paths inside a git repository (or with bounded-walk overflow) whose tracked status could not be checked. */
  unknown: Set<string>;
  /** Directory candidates containing a `.git` entry at or below them. */
  containsGitRepo: Set<string>;
}

export const TRACKED_STATUS_HEADER = "SWEEP_TRACKED_V4";

export interface GitTrackedOptions {
  /** Pre-computed nested-`.git` outcomes gathered during scan/sizing walks. */
  nestedGitHints?: ReadonlyMap<string, NestedGitCheckStatus> | undefined;
}

function emptyTrackedResult(): GitTrackedResult {
  return { tracked: new Set(), unknown: new Set(), containsGitRepo: new Set() };
}

function buildEngineTrackedRequest(
  paths: readonly string[],
  options?: GitTrackedOptions,
): { args: string[]; input: string } {
  const hints = options?.nestedGitHints;
  if (hints && hints.size > 0 && readRustEngineCapabilities()?.trackedStatusHints === true) {
    const records = paths.map((path) => {
      const hint = hints.get(path);
      const tag =
        hint === "not_found" ? "N" : hint === "found" ? "F" : hint === "unknown" ? "U" : "?";
      return `${tag}\t${path}`;
    });
    return { args: ["tracked", "--status-hints"], input: `${records.join("\0")}\0` };
  }
  return { args: ["tracked", "--status"], input: `${paths.join("\0")}\0` };
}

function parseEngineTrackedStdout(
  stdout: string,
  asked: ReadonlySet<string>,
): GitTrackedResult | null {
  if (!stdout.endsWith("\0")) return null;
  const records = stdout.split("\0");
  if (records[0] !== TRACKED_STATUS_HEADER) return null;
  const tracked = new Set<string>();
  const unknown = new Set<string>();
  const containsGitRepo = new Set<string>();
  for (let i = 1; i < records.length; i++) {
    const entry = records[i];
    if (!entry) continue;
    if (entry.startsWith("T\t")) {
      const path = entry.slice(2);
      if (asked.has(path)) tracked.add(path);
    } else if (entry.startsWith("U\t")) {
      const path = entry.slice(2);
      if (asked.has(path)) unknown.add(path);
    } else if (entry.startsWith("R\t")) {
      const path = entry.slice(2);
      if (asked.has(path)) containsGitRepo.add(path);
    } else {
      return null;
    }
  }
  for (const path of tracked) unknown.delete(path);
  return { tracked, unknown, containsGitRepo };
}

/**
 * Classify `paths` into git-tracked, unknown-status, and nested-repository
 * subsets. Paths outside any repository with no nested `.git` appear in none
 * of the sets. When a repository's tracked files cannot be verified, its paths
 * are reported in `unknown` so callers fail closed instead of treating them as
 * untracked.
 *
 * When a compatible `SWEEP_TRACKED_V4` native engine is available, it runs the
 * same git-first rule across repositories in parallel (falling back to its
 * validated native index reader only when `git` is unavailable). Without a
 * compatible engine, git answers directly here.
 */
export function gitTrackedPaths(
  paths: readonly string[],
  options?: GitTrackedOptions,
): GitTrackedResult {
  if (paths.length === 0) return emptyTrackedResult();
  return gitTrackedPathsViaEngine(paths, options) ?? gitTrackedPathsViaGit(paths, options);
}

/** Async variant using bounded concurrency for multi-repo git queries. */
export async function gitTrackedPathsAsync(
  paths: readonly string[],
  options?: GitTrackedOptions,
): Promise<GitTrackedResult> {
  if (paths.length === 0) return emptyTrackedResult();
  return (
    (await gitTrackedPathsViaEngineAsync(paths, options)) ??
    (await gitTrackedPathsViaGitAsync(paths, options))
  );
}

/** Null when the engine is unavailable or did not speak `SWEEP_TRACKED_V4` cleanly. */
export function gitTrackedPathsViaEngine(
  paths: readonly string[],
  options?: GitTrackedOptions,
): GitTrackedResult | null {
  const probe = probeRustEngine();
  if (!probe.available) return null;
  let engine: string;
  try {
    engine = acquireRustEngine().identity.path;
  } catch {
    return null;
  }
  const { args, input } = buildEngineTrackedRequest(paths, options);
  const result = spawnSync(engine, args, {
    input,
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
    maxBuffer: MAX_GIT_STDOUT_BYTES,
    stdio: ["pipe", "pipe", "ignore"],
  });
  if (
    result.error !== undefined ||
    result.signal !== null ||
    result.status !== 0 ||
    typeof result.stdout !== "string"
  ) {
    return null;
  }
  return parseEngineTrackedStdout(result.stdout, new Set(paths));
}

/** Async variant of `gitTrackedPathsViaEngine`. */
export async function gitTrackedPathsViaEngineAsync(
  paths: readonly string[],
  options?: GitTrackedOptions,
): Promise<GitTrackedResult | null> {
  const probe = probeRustEngine();
  if (!probe.available) return null;
  let engine: string;
  try {
    engine = acquireRustEngine().identity.path;
  } catch {
    return null;
  }
  const { args, input } = buildEngineTrackedRequest(paths, options);
  const stdout = await runProcessAsync(engine, args, {
    stdin: input,
    timeoutMs: 60_000,
    maxBytes: MAX_GIT_STDOUT_BYTES,
  });
  if (stdout === null) return null;
  return parseEngineTrackedStdout(stdout, new Set(paths));
}

interface FoldingRules {
  ignoreCase: boolean;
  precomposeUnicode: boolean;
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function foldPath(value: string, rules: FoldingRules): string {
  if (!rules.ignoreCase && !rules.precomposeUnicode) return value;
  const normalized = rules.precomposeUnicode && !isAscii(value) ? value.normalize("NFC") : value;
  return rules.ignoreCase ? normalized.toLowerCase() : normalized;
}

function parseGitBool(raw: string | undefined): boolean | null {
  if (raw === undefined) return true;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return false;
  if (trimmed === "true" || trimmed === "yes" || trimmed === "on" || trimmed === "1") return true;
  if (trimmed === "false" || trimmed === "no" || trimmed === "off" || trimmed === "0") return false;
  return null;
}

const nativeRealpath = realpathSync.native ?? realpathSync;

export function normalizeWinCanonical(path: string): string {
  let stripped = path.replaceAll("/", "\\");
  const upper = stripped.toUpperCase();
  if (upper.startsWith("\\\\?\\UNC\\")) {
    stripped = `\\\\${stripped.slice(8)}`;
  } else if (stripped.startsWith("\\\\?\\")) {
    stripped = stripped.slice(4);
  }
  if (stripped.length > 3 && stripped.endsWith("\\")) {
    stripped = stripped.replace(/\\+$/, "");
  }
  return stripped.toLowerCase();
}

export function sameRepoRoot(expected: string, reported: string): boolean {
  if (!IS_WINDOWS) {
    try {
      const a = statSync(expected, { bigint: true });
      const b = statSync(reported, { bigint: true });
      if (a.ino !== 0n && b.ino !== 0n) {
        return a.dev === b.dev && a.ino === b.ino;
      }
    } catch {
      // Fall through to realpath comparison.
    }
  }
  try {
    const a = nativeRealpath(expected);
    const b = nativeRealpath(reported);
    return IS_WINDOWS ? normalizeWinCanonical(a) === normalizeWinCanonical(b) : a === b;
  } catch {
    return false;
  }
}

function runProcessAsync(
  binary: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    stdin?: string;
    timeoutMs: number;
    maxBytes: number;
    consume?: (chunk: Buffer) => void;
  },
): Promise<string | null> {
  return new Promise((resolvePromise) => {
    let settled = false;
    let stdoutBytes = 0;
    const chunks: Buffer[] = [];
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(binary, [...args], {
        env: options.env ?? process.env,
        stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "ignore"],
      });
    } catch {
      resolvePromise(null);
      return;
    }
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const abort = () => {
      if (settled) return;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Child may already be exiting.
      }
      finish(null);
    };
    const timer = setTimeout(abort, options.timeoutMs);
    timer.unref();
    if (options.stdin !== undefined && proc.stdin) {
      proc.stdin.on("error", () => {
        // Ignore EPIPE when child exits before reading full stdin.
      });
      proc.stdin.end(options.stdin);
    }
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxBytes) return abort();
      try {
        if (options.consume) options.consume(chunk);
        else chunks.push(chunk);
      } catch {
        abort();
      }
    });
    proc.stdout?.on("error", abort);
    proc.on("error", () => finish(null));
    proc.on("close", (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal !== null) {
        finish(null);
        return;
      }
      finish(options.consume ? "" : Buffer.concat(chunks).toString("utf8"));
    });
  });
}

function runGitSubcommand(
  gitBinary: string,
  safeArgs: readonly string[],
  root: string,
  subcommandArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  maxBuffer: number,
): string | null {
  const result = spawnSync(gitBinary, [...safeArgs, "-C", root, ...subcommandArgs], {
    env,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (
    result.error !== undefined ||
    result.signal !== null ||
    result.status !== 0 ||
    typeof result.stdout !== "string"
  ) {
    return null;
  }
  return result.stdout;
}

function runGitSubcommandAsync(
  gitBinary: string,
  safeArgs: readonly string[],
  root: string,
  subcommandArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  maxBytes: number,
): Promise<string | null> {
  return runProcessAsync(gitBinary, [...safeArgs, "-C", root, ...subcommandArgs], {
    env,
    timeoutMs: TIMEOUT_MS,
    maxBytes,
  });
}

function parseToplevelStdout(root: string, stdout: string | null): boolean {
  if (stdout === null) return false;
  const trimmed = stdout.replace(/[\r\n]+$/, "");
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return false;
  return sameRepoRoot(root, trimmed);
}

function verifyGitToplevel(
  gitBinary: string,
  safeArgs: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const stdout = runGitSubcommand(
    gitBinary,
    safeArgs,
    root,
    ["rev-parse", "--show-toplevel"],
    env,
    MAX_GIT_META_BYTES,
  );
  return parseToplevelStdout(root, stdout);
}

function parseFoldingConfigStdout(stdout: string | null): FoldingRules | null {
  if (stdout === null) return null;
  if (stdout.length > 0 && !stdout.endsWith("\0")) return null;
  // Fail toward the platform's case-insensitivity when core.ignorecase is absent.
  let ignoreCase = CASE_INSENSITIVE_DOT_GIT;
  let precomposeUnicode = false;
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const nl = record.indexOf("\n");
    const key = nl < 0 ? record : record.slice(0, nl);
    const val = nl < 0 ? undefined : record.slice(nl + 1);
    if (key === "core.ignorecase") {
      const parsed = parseGitBool(val);
      if (parsed === null) return null;
      ignoreCase = parsed;
    } else if (key === "core.precomposeunicode") {
      const parsed = parseGitBool(val);
      if (parsed === null) return null;
      precomposeUnicode = parsed;
    }
  }
  return {
    ignoreCase,
    precomposeUnicode: precomposeUnicode || IS_MACOS,
  };
}

function readGitFoldingConfig(
  gitBinary: string,
  safeArgs: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
): FoldingRules | null {
  const stdout = runGitSubcommand(
    gitBinary,
    safeArgs,
    root,
    ["config", "--list", "--null"],
    env,
    MAX_GIT_META_BYTES,
  );
  return parseFoldingConfigStdout(stdout);
}

async function readGitFoldingConfigAsync(
  gitBinary: string,
  safeArgs: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<FoldingRules | null> {
  const stdout = await runGitSubcommandAsync(
    gitBinary,
    safeArgs,
    root,
    ["config", "--list", "--null"],
    env,
    MAX_GIT_META_BYTES,
  );
  return parseFoldingConfigStdout(stdout);
}

function matchEntries(
  entries: readonly string[],
  rels: ReadonlyArray<{ rel: string; path: string }>,
  rules: FoldingRules,
  tracked: Set<string>,
): void {
  if (rels.length === 0) return;
  const match = entryMatcher(rels, rules, tracked);
  for (const file of entries) match(file);
}

function entryMatcher(
  rels: ReadonlyArray<{ rel: string; path: string }>,
  rules: FoldingRules,
  tracked: Set<string>,
): (file: string) => void {
  const byKey = new Map<string, string[]>();
  for (const item of rels) {
    const key = foldPath(item.rel, rules);
    const list = byKey.get(key);
    if (list) list.push(item.path);
    else byKey.set(key, [item.path]);
  }
  return (file) => {
    let prefix = foldPath(file, rules);
    for (;;) {
      const paths = byKey.get(prefix);
      if (paths !== undefined) {
        for (const path of paths) tracked.add(path);
      }
      const cut = prefix.lastIndexOf("/");
      if (cut < 0) break;
      prefix = prefix.slice(0, cut);
    }
  };
}

const BASE_FOLDING_RULES: FoldingRules = { ignoreCase: false, precomposeUnicode: IS_MACOS };
const MAX_FOLDING_RULES: FoldingRules = { ignoreCase: true, precomposeUnicode: true };

function collectRepoDiscovery(
  paths: readonly string[],
  options?: GitTrackedOptions,
): {
  tracked: Set<string>;
  unknown: Set<string>;
  containsGitRepo: Set<string>;
  byRoot: Map<string, string[]>;
} {
  const tracked = new Set<string>();
  const unknown = new Set<string>();
  const containsGitRepo = new Set<string>();
  const rootCache = new Map<string, readonly string[]>();
  const byRoot = new Map<string, string[]>();
  const dirCandidates: string[] = [];

  for (const path of paths) {
    const dirCheck = isRealDirectory(path);
    if (dirCheck.permissionDenied) unknown.add(path);
    const start = dirCheck.isDir ? path : dirname(path);
    for (const root of findEnclosingRepoRoots(start, rootCache)) {
      const list = byRoot.get(root);
      if (list) list.push(path);
      else byRoot.set(root, [path]);
    }
    if (dirCheck.isDir) {
      dirCandidates.push(path);
    }
  }

  const hints = options?.nestedGitHints;
  for (const dir of dirCandidates) {
    const nested = hints?.get(dir) ?? scanCandidateForDotGit(dir);
    if (nested === "found") containsGitRepo.add(dir);
    else if (nested === "unknown") unknown.add(dir);
  }

  return { tracked, unknown, containsGitRepo, byRoot };
}

function splitRepoMembers(
  root: string,
  members: readonly string[],
): {
  repoRootMembers: string[];
  rels: Array<{ rel: string; path: string }>;
  outOfRoot: string[];
} {
  const repoRootMembers: string[] = [];
  const rels: Array<{ rel: string; path: string }> = [];
  const outOfRoot: string[] = [];
  for (const path of members) {
    const rawRel = relative(root, path);
    if (rawRel === "") {
      repoRootMembers.push(path);
      continue;
    }
    const rel = IS_WINDOWS ? rawRel.split(sep).join("/") : rawRel;
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
      outOfRoot.push(path);
      continue;
    }
    rels.push({ rel, path });
  }
  return { repoRootMembers, rels, outOfRoot };
}

function prepareLsFilesMatches(
  stdout: string | null,
  repoRootMembers: readonly string[],
  rels: ReadonlyArray<{ rel: string; path: string }>,
): {
  failed: boolean;
  repoTracked: Set<string>;
  entries: string[];
  remaining: Array<{ rel: string; path: string }>;
  needsFoldingConfig: boolean;
} {
  if (stdout === null || (stdout.length > 0 && !stdout.endsWith("\0"))) {
    return {
      failed: true,
      repoTracked: new Set(),
      entries: [],
      remaining: [],
      needsFoldingConfig: false,
    };
  }
  const entries = stdout.split("\0").filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    return {
      failed: false,
      repoTracked: new Set(),
      entries,
      remaining: [],
      needsFoldingConfig: false,
    };
  }
  const repoTracked = new Set<string>(repoRootMembers);
  if (rels.length === 0) {
    return {
      failed: false,
      repoTracked,
      entries,
      remaining: [],
      needsFoldingConfig: false,
    };
  }
  matchEntries(entries, rels, BASE_FOLDING_RULES, repoTracked);
  const remaining = rels.filter((item) => !repoTracked.has(item.path));
  if (remaining.length === 0) {
    return {
      failed: false,
      repoTracked,
      entries,
      remaining,
      needsFoldingConfig: false,
    };
  }
  const potential = new Set<string>();
  matchEntries(entries, remaining, MAX_FOLDING_RULES, potential);
  return {
    failed: false,
    repoTracked,
    entries,
    remaining,
    needsFoldingConfig: potential.size > 0,
  };
}

function finalizeFoldedMatches(
  entries: readonly string[],
  remaining: ReadonlyArray<{ rel: string; path: string }>,
  rules: FoldingRules | null,
  repoTracked: Set<string>,
): boolean {
  if (rules === null) return false;
  if (
    rules.ignoreCase !== BASE_FOLDING_RULES.ignoreCase ||
    rules.precomposeUnicode !== BASE_FOLDING_RULES.precomposeUnicode
  ) {
    matchEntries(entries, remaining, rules, repoTracked);
  }
  return true;
}

/**
 * Sanitized `git ls-files -z --cached --full-name` across every enclosing
 * repository (including directory candidates themselves) plus bounded `.git`
 * descent inside directory candidates.
 */
export function gitTrackedPathsViaGit(
  paths: readonly string[],
  options?: GitTrackedOptions,
): GitTrackedResult {
  if (paths.length === 0) return emptyTrackedResult();
  const { tracked, unknown, containsGitRepo, byRoot } = collectRepoDiscovery(paths, options);

  if (byRoot.size === 0) {
    for (const path of tracked) unknown.delete(path);
    return { tracked, unknown, containsGitRepo };
  }

  const gitBinary = lookupExecutable("git").resolvedPath;
  let safeArgs: string[] | undefined;
  if (gitBinary) {
    try {
      safeArgs = gitSafeArgs();
    } catch {
      safeArgs = undefined;
    }
  }
  if (!gitBinary || !safeArgs) {
    for (const members of byRoot.values()) {
      for (const path of members) unknown.add(path);
    }
    for (const path of tracked) unknown.delete(path);
    return { tracked, unknown, containsGitRepo };
  }
  const env = gitEnv();

  for (const [root, members] of byRoot) {
    const { repoRootMembers, rels, outOfRoot } = splitRepoMembers(root, members);
    for (const path of outOfRoot) unknown.add(path);
    if (repoRootMembers.length === 0 && rels.length === 0) continue;

    if (!verifyGitToplevel(gitBinary, safeArgs, root, env)) {
      for (const path of members) unknown.add(path);
      continue;
    }

    const stdout = runGitSubcommand(
      gitBinary,
      safeArgs,
      root,
      ["ls-files", "-z", "--cached", "--full-name"],
      env,
      MAX_GIT_STDOUT_BYTES,
    );
    const prepared = prepareLsFilesMatches(stdout, repoRootMembers, rels);
    if (prepared.failed) {
      for (const path of members) unknown.add(path);
      continue;
    }
    if (prepared.needsFoldingConfig) {
      const rules = readGitFoldingConfig(gitBinary, safeArgs, root, env);
      if (
        !finalizeFoldedMatches(prepared.entries, prepared.remaining, rules, prepared.repoTracked)
      ) {
        for (const path of members) unknown.add(path);
        continue;
      }
    }

    for (const path of prepared.repoTracked) tracked.add(path);
  }

  for (const path of tracked) unknown.delete(path);
  return { tracked, unknown, containsGitRepo };
}

// The .git entry can be a directory or a gitfile linking a worktree.
// Reject a replacement or rewrite while the asynchronous queries run.
function gitMarker(root: string): string | undefined {
  try {
    const stat = lstatSync(join(root, ".git"), { bigint: true });
    if (!stat.isDirectory() && !stat.isFile()) return undefined;
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}`;
  } catch {
    return undefined;
  }
}

// Retain candidate matches, never a whole index per worker. Git config is
// only needed for ambiguous names, so collect the possible folding outcomes
// in one pass without launching another Git process for exact matches.
async function streamTrackedMembers(
  gitBinary: string,
  args: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
  repoRootMembers: readonly string[],
  rels: ReadonlyArray<{ rel: string; path: string }>,
): Promise<Set<string> | null> {
  const outcome = (rules: FoldingRules) => {
    const paths = new Set<string>();
    return { paths, match: entryMatcher(rels, rules, paths) };
  };
  // A file below the deepest candidate cannot add a match beyond that
  // prefix. Avoid normalizing and hashing irrelevant filename suffixes.
  const depth = rels.reduce((max, item) => Math.max(max, item.rel.split("/").length), 0);
  const exact = outcome(BASE_FOLDING_RULES);
  const folded = outcome(MAX_FOLDING_RULES);
  const caseOnly = IS_MACOS ? folded : outcome({ ignoreCase: true, precomposeUnicode: false });
  const unicodeOnly = IS_MACOS ? exact : outcome({ ignoreCase: false, precomposeUnicode: true });
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let tail = "";
  let hasEntries = false;
  const status = await runProcessAsync(
    gitBinary,
    [...args, "-C", root, "ls-files", "-z", "--cached", "--full-name"],
    {
      env,
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_GIT_STDOUT_BYTES,
      consume(chunk) {
        const text = tail + decoder.decode(chunk, { stream: true });
        let start = 0;
        for (;;) {
          const end = text.indexOf("\0", start);
          if (end < 0) break;
          let file = text.slice(start, end);
          if (!file || file.length > MAX_GIT_PATH_CHARS) throw new Error("Invalid Git index path");
          hasEntries = true;
          start = end + 1;
          if (depth === 0) continue;
          let slash = -1;
          for (let i = 0; i < depth; i++) {
            slash = file.indexOf("/", slash + 1);
            if (slash < 0) break;
          }
          if (slash >= 0) file = file.slice(0, slash);
          exact.match(file);
          folded.match(file);
          if (!IS_MACOS) {
            caseOnly.match(file);
            unicodeOnly.match(file);
          }
        }
        tail = text.slice(start);
        if (tail.length > MAX_GIT_PATH_CHARS) throw new Error("Unterminated Git index path");
      },
    },
  );
  if (status === null || tail) return null;
  try {
    if (decoder.decode()) return null;
  } catch {
    return null;
  }
  const result = exact.paths;
  if (hasEntries) for (const path of repoRootMembers) result.add(path);
  if ([...folded.paths].some((path) => !result.has(path))) {
    const rules = await readGitFoldingConfigAsync(gitBinary, args, root, env);
    if (!rules) return null;
    const extra = rules.ignoreCase
      ? rules.precomposeUnicode
        ? folded
        : caseOnly
      : rules.precomposeUnicode
        ? unicodeOnly
        : exact;
    for (const path of extra.paths) result.add(path);
  }
  return result;
}

/**
 * Bounded-concurrency async equivalent of `gitTrackedPathsViaGit` for
 * multi-repository scan roots.
 */
export async function gitTrackedPathsViaGitAsync(
  paths: readonly string[],
  options?: GitTrackedOptions,
): Promise<GitTrackedResult> {
  if (paths.length === 0) return emptyTrackedResult();
  const { tracked, unknown, containsGitRepo, byRoot } = collectRepoDiscovery(paths, options);

  if (byRoot.size === 0) {
    for (const path of tracked) unknown.delete(path);
    return { tracked, unknown, containsGitRepo };
  }

  const gitBinary = lookupExecutable("git").resolvedPath;
  let safeArgs: string[] | undefined;
  if (gitBinary) {
    try {
      safeArgs = gitSafeArgs();
    } catch {
      safeArgs = undefined;
    }
  }
  if (!gitBinary || !safeArgs) {
    for (const members of byRoot.values()) {
      for (const path of members) unknown.add(path);
    }
    for (const path of tracked) unknown.delete(path);
    return { tracked, unknown, containsGitRepo };
  }
  const env = gitEnv();
  const repos = [...byRoot.entries()];

  await mapPool(repos, GIT_QUERY_CONCURRENCY, async ([root, members]) => {
    const { repoRootMembers, rels, outOfRoot } = splitRepoMembers(root, members);
    for (const path of outOfRoot) unknown.add(path);
    if (repoRootMembers.length === 0 && rels.length === 0) return;

    // Verify before listing. Pin both later commands to the exact Git
    // directory returned alongside the root, including for linked worktrees.
    const marker = gitMarker(root);
    const identity = await runGitSubcommandAsync(
      gitBinary,
      safeArgs,
      root,
      ["rev-parse", "--show-toplevel", "--absolute-git-dir"],
      env,
      MAX_GIT_META_BYTES,
    );
    const lines = identity?.split(/\r?\n/);
    const gitDir = lines?.[1];
    if (
      !marker ||
      lines?.length !== 3 ||
      lines[2] !== "" ||
      !parseToplevelStdout(root, lines[0] ?? null) ||
      !gitDir ||
      !isAbsolute(gitDir) ||
      /[\0\r\n\uFFFD]/.test(gitDir)
    ) {
      for (const path of members) unknown.add(path);
      return;
    }

    const matches = await streamTrackedMembers(
      gitBinary,
      [...safeArgs, `--git-dir=${gitDir}`],
      root,
      env,
      repoRootMembers,
      rels,
    );
    if (!matches || gitMarker(root) !== marker) {
      for (const path of members) unknown.add(path);
      return;
    }
    for (const path of matches) tracked.add(path);
  });

  for (const path of tracked) unknown.delete(path);
  return { tracked, unknown, containsGitRepo };
}
