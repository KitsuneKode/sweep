import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { open, rename, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type {
  CleanResult,
  PathFailure,
  ScanEntry,
  FilesystemIdentity,
} from "@kitsunekode/sweep-protocol";
import { identityFromStat, sameFilesystemIdentity } from "./filesystem-identity.js";
import { assertNoMountsWithin, readLinuxMountPoints } from "./mount-boundary.js";
import { mapPool } from "./async-pool.js";
import { checkedBytes } from "./resource-budget.js";
import { moveIntoTrashSlot } from "./trash-slot.js";
import {
  isPathWithinRoot,
  isReparsePointOrSymlink,
  pathHasProtectedVcsSegment,
} from "./guardrails.js";

const DELETE_CONCURRENCY = 4;

type DirectoryHandle = Awaited<ReturnType<typeof open>>;

/** A directory opened and identified before a mutation inside it. */
interface PinnedDirectory {
  path: string;
  handle: DirectoryHandle;
  dev: bigint;
  ino: bigint;
}

/**
 * Open and identify each directory a mutation will change, before it runs.
 * The mutation is reported only after `syncPinned` flushes these exact
 * inodes: without that a power loss can roll back an unlink or rename while
 * the apply journal receipt, fsynced later, survives and certifies it.
 * Windows cannot open a directory through Node's POSIX API and skips this;
 * on macOS Bun's fsync is a plain fsync, not F_FULLFSYNC (documented residual).
 */
async function pinDirectories(paths: Iterable<string>): Promise<PinnedDirectory[]> {
  if (process.platform === "win32") return [];
  const pins: PinnedDirectory[] = [];
  try {
    for (const path of new Set(paths)) {
      // Follows a symlinked ancestor: the resolved directory holds the entry.
      const handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
      try {
        const pinned = await handle.stat({ bigint: true });
        const named = statSync(path, { bigint: true });
        if (pinned.dev !== named.dev || pinned.ino !== named.ino)
          throw Object.assign(new Error(`${path} changed while it was being pinned`), {
            code: "EDIRCHANGED",
          });
        pins.push({ path, handle, dev: pinned.dev, ino: pinned.ino });
      } catch (error) {
        await handle.close();
        throw error;
      }
    }
    return pins;
  } catch (error) {
    await releasePins(pins);
    throw error;
  }
}

/** Sync exactly the pinned directories. A path that no longer names its
 * pinned inode means the mutated directory was moved or replaced: the
 * change's durability is unknown, so it is never reported as done. */
async function syncPinned(pins: PinnedDirectory[]): Promise<void> {
  for (const pin of pins) {
    let named;
    try {
      named = statSync(pin.path, { bigint: true });
    } catch {
      named = undefined;
    }
    if (!named || named.dev !== pin.dev || named.ino !== pin.ino)
      throw Object.assign(
        new Error(
          `mutation completed, but ${pin.path} was replaced before it could be synced; its durability is unknown`,
        ),
        { code: "EDIRCHANGED" },
      );
    try {
      await pin.handle.sync();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "EIO";
      throw Object.assign(
        new Error(
          `mutation completed, but ${pin.path} could not be synced (${code}); it may not survive a power loss`,
        ),
        { code },
      );
    }
  }
}

async function releasePins(pins: PinnedDirectory[]): Promise<void> {
  for (const pin of pins.splice(0)) {
    try {
      await pin.handle.close();
    } catch {
      /* Closing a read-only directory handle changes nothing on disk. */
    }
  }
}

const CASE_FOLD_PATHS = process.platform === "darwin" || process.platform === "win32";

export interface CleanOptions {
  /** Fires immediately before the remove or trash rename, while that path is in flight. */
  onBegin?: ((entry: ScanEntry, index: number, total: number) => void) | undefined;
  /**
   * Fires once per processed entry with `succeeded` = whether it actually
   * deleted/moved - a failed entry must not paint as freed bytes.
   */
  onProgress?:
    | ((entry: ScanEntry, index: number, total: number, succeeded: boolean) => void)
    | undefined;
  /**
   * JS engine: checked before each delete; true stops scheduling new work.
   * Unprocessed entries appear in neither `deleted` nor `failedPaths`.
   */
  isCancelled?: (() => boolean) | undefined;
  /**
   * When set, entries are moved into this directory instead of deleted.
   * `trashDir` must live on the same filesystem as the entries - moves are
   * atomic renames, never copy-and-delete.
   */
  trashDir?: string | undefined;
  /**
   * Root that entry paths are relativized against for the trash layout.
   * Required when `trashDir` is set; entries outside it are failed rather
   * than moved.
   */
  trashRoot?: string | undefined;
  /**
   * Root that each entry's parent must resolve inside of at delete time.
   * Revalidation checks run once at plan load; a symlinked ancestor planted
   * afterwards would redirect rm/rename outside the target. The parent is
   * re-canonicalized inside each worker immediately before the delete so the
   * escape window shrinks to the syscall itself (a fully race-free delete
   * needs fd-relative operations, which Node's fs API doesn't expose).
   */
  containmentRoot?: string | undefined;
  containmentIdentity?: FilesystemIdentity | undefined;
}

/**
 * Comparison key for dedupe and outcome mapping: the *canonical* parent
 * (realpath) joined to the leaf name, case-folded where the filesystem
 * folds. Lexical keys let a forged plan list the same inode twice through a
 * symlinked ancestor (`sub/x` and `alias/x` where `alias` -> `sub`) - the
 * pair survives dedupe and two delete jobs race onto one target. The leaf
 * itself is NEVER resolved: two symlink candidates pointing at one target
 * are distinct unlinks, not duplicates.
 */
export function dedupeKey(path: string): string {
  const normalized = normalize(resolve(path));
  let key = normalized;
  try {
    key = join(realpathSync(dirname(normalized)), basename(normalized));
  } catch {
    // Parent unreadable or vanished - the lexical key still dedupes identical
    // spellings, and the entry's own lstat reports missing downstream.
  }
  return CASE_FOLD_PATHS ? key.toLowerCase() : key;
}

/**
 * Filter out candidate entries that are contained within an ancestor candidate
 * that is already scheduled for recursive removal - and exact-path duplicates.
 * A crafted plan can list the same path under two ids; concurrent rm on the
 * same target then double-counts deletions in the report.
 *
 * Sort is lexicographic so a parent path is retained before any children that
 * start with that prefix. Ancestor probing walks the entry's own parent chain
 * against a set of retained directory keys: O(n * path-depth), not O(n²).
 */
export function deduplicateNestedEntries(entries: ScanEntry[]): ScanEntry[] {
  // Sort shallowest paths first. Byte order, not localeCompare: ICU collation
  // is locale-dependent and would sort differently from the Rust engine's
  // byte-wise cmp, producing different retained sets for paths that differ
  // only in case or punctuation. Keys are computed once per entry - inside
  // the comparator they'd be O(n log n) computations instead of O(n).
  const keyed = entries.map((entry) => ({ key: dedupeKey(entry.path), entry }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const retained: ScanEntry[] = [];
  const retainedExact = new Set<string>();
  const retainedDirs = new Set<string>();

  for (const { key, entry } of keyed) {
    if (retainedExact.has(key)) continue;
    let insideRetained = false;
    let dir = dirname(key);
    // dirname("/") is "/" - stop when the parent stops shrinking or the
    // walk would spin forever at the filesystem root.
    while (dir.length < key.length) {
      if (retainedDirs.has(dir)) {
        insideRetained = true;
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (insideRetained) continue;
    retainedExact.add(key);
    if (entry.entryType === "directory" && !entry.isSymlink) {
      retainedDirs.add(key);
    }
    retained.push(entry);
  }

  return retained;
}

/** lstat-based existence check - a dangling symlink still occupies the slot. */
function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

interface TrashRootPin {
  path: string;
  dev: bigint;
  ino: bigint;
}

/**
 * Move an entry into the trash dir, preserving its path relative to
 * `trashRoot`. `rename` on a symlink moves the link itself, never the target.
 * A path outside `trashRoot` or an absolute relative result is refused -
 * the trash layout must stay inside `trashDir`.
 *
 * `trashPin` is the trash root's path and identity pinned once in `clean()`:
 * re-resolving it per move would follow a post-validation swap and the
 * "destination under wherever trashDir currently resolves" check becomes
 * tautological. The pin is compared per move so a swapped trash root fails.
 */
async function moveToTrash(
  entry: ScanEntry,
  trashDir: string,
  trashRoot: string,
  trashPin: TrashRootPin | undefined,
): Promise<{ destination: string; syncError?: Error }> {
  const rel = relative(trashRoot, entry.path);
  // `..foo` is a legal directory name - only an actual `..` first segment
  // means escape, not a leading-dots spelling.
  const escapes = !rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  if (escapes) {
    throw new Error(`trash destination escapes root for ${entry.path}`);
  }

  // POSIX rename silently REPLACES an existing destination - a check-then-
  // rename gap lets case/normalization-folded names racing for one slot
  // destroy whichever moved first (the trash promise is recoverability).
  // Claiming the slot with a type-matched placeholder is atomic: a loser
  // gets EEXIST and bumps the suffix. A dir claim must be a dir and a file
  // claim a file, because rename only replaces a same-shaped destination.
  const wantDirSlot = entry.entryType === "directory" && !entry.isSymlink;
  for (let suffix = 1; suffix < 512; suffix++) {
    const destination = join(trashDir, suffix === 1 ? rel : `${rel}-${suffix}`);
    // Build the parent chain one verified segment at a time instead of a
    // recursive mkdir: a symlink planted inside the trash layout would
    // otherwise redirect both the mkdir AND the rename outside the trash
    // root. Each existing segment must be a real directory.
    const created = ensureTrashParent(trashDir, dirname(destination), trashPin);
    // Both ends of the rename, plus the parent of every directory this move
    // created, are pinned now and synced after it.
    const pins =
      process.platform === "win32"
        ? []
        : await pinDirectories([
            dirname(entry.path),
            dirname(destination),
            ...created.map((dir) => dirname(dir)),
          ]);
    try {
      if (process.platform === "win32") {
        try {
          await moveIntoTrashSlot(entry.path, destination);
          return { destination: join(destination, "payload") };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw error;
        }
      }
      try {
        if (wantDirSlot) {
          mkdirSync(destination);
        } else {
          closeSync(openSync(destination, "wx"));
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      try {
        // The placeholder is consumed by the rename - the destination path now
        // holds the real entry. A failed rename removes the claim so the slot
        // doesn't leak.
        await rename(entry.path, destination);
      } catch (error) {
        try {
          if (wantDirSlot) rmdirSync(destination);
          else unlinkSync(destination);
        } catch {
          // Best effort: a stray empty placeholder is litter, not data loss.
        }
        throw error;
      }
      // The payload is in the trash now. A sync failure must not lose where it
      // went: the caller records the destination as non-durable evidence.
      try {
        await syncPinned(pins);
        return { destination };
      } catch (error) {
        return { destination, syncError: error as Error };
      }
    } finally {
      await releasePins(pins);
    }
  }
  throw new Error(`no free trash slot under ${trashDir} for ${entry.path}`);
}

/**
 * Walk `parent` down from `trashDir` creating each missing segment, refusing
 * any existing segment that is not a real directory. A planted symlink (or
 * file) inside the trash layout fails here instead of redirecting the move.
 */
function ensureTrashParent(
  trashDir: string,
  parent: string,
  trashPin: TrashRootPin | undefined,
): string[] {
  // The pin check rides along: a trashDir swapped to a symlink mid-apply
  // re-resolves somewhere else and the comparison fails closed.
  if (trashPin === undefined || realpathSync(trashDir) !== trashPin.path) {
    throw new Error(`trash root ${trashDir} changed during apply`);
  }
  const currentRoot = statSync(trashDir, { bigint: true });
  if (currentRoot.dev !== trashPin.dev || currentRoot.ino !== trashPin.ino) {
    throw new Error(`trash root ${trashDir} changed during apply`);
  }
  const relParent = relative(trashDir, parent);
  if (isAbsolute(relParent)) {
    throw new Error(`trash parent escapes ${trashDir}`);
  }
  let cursor = trashDir;
  const created: string[] = [];
  for (const segment of relParent.split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    try {
      const stat = lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`trash layout contains a non-directory segment: ${cursor}`);
      }
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      mkdirSync(cursor);
      created.push(cursor);
    } catch (mkdirError) {
      // A racing creator is fine if what landed is a real directory.
      if ((mkdirError as NodeJS.ErrnoException).code === "EEXIST") {
        const stat = lstatSync(cursor);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          // Its creator may not have synced it yet.
          created.push(cursor);
          continue;
        }
      }
      throw mkdirError;
    }
  }
  return created;
}

/**
 * Delete all entries in the list with bounded concurrency - or move them to
 * `options.trashDir` when trash mode is requested.
 *
 * Symlinks are removed with unlink (removes the link entry, not the target).
 * Reparse points / NTFS junctions on Windows are unlinked/removed safely without recursion.
 * Files are removed with unlink and directories with rm({ recursive: true }) -
 * force stays off so a vanished or renamed-away entry reports honestly, and
 * the file/dir dispatch means a top-level type swap fails instead of being
 * deleted as the wrong kind. Residual: Node's fs API has no fd-relative
 * delete. The surrounding ancestor and mount boundaries still need stronger
 * protection; Rust's std remover protects interior symlink races on supported
 * platforms, but that does not make sweep's full operation race-free.
 *
 * Returns a CleanResult with stats. Never throws for per-entry failures -
 * failed entries are collected. When `isCancelled` turns true, unprocessed
 * entries are skipped: they appear in neither `deleted` nor `failedPaths`,
 * so callers can detect interruption via
 * `deleted.length + failedPaths.length < deduplicated.length`.
 */
export async function clean(
  entries: ScanEntry[],
  options: CleanOptions = {},
): Promise<CleanResult> {
  const startTime = Date.now();
  const deleted: ScanEntry[] = [];
  const failedPaths: PathFailure[] = [];
  const trashMoves: NonNullable<CleanResult["trashMoves"]> = [];

  if ((options.trashDir === undefined) !== (options.trashRoot === undefined)) {
    throw new Error("clean(): trashDir and trashRoot must be set together");
  }

  // Resolve the containment root once - every worker re-canonicalizes the
  // entry's *parent* against it right before the delete. A supplied root
  // that cannot resolve is NOT "no check": it fails every entry closed.
  // The (dev, ino) pair is pinned too: a root renamed away and recreated
  // under the same spelling resolves to the same path but is a different
  // directory - identity, not string equality.
  const containmentRequired = options.containmentRoot !== undefined;
  let realContainmentRoot: string | undefined;
  let containmentRootId: { dev: bigint; ino: bigint } | undefined;
  if (containmentRequired) {
    try {
      realContainmentRoot = realpathSync(options.containmentRoot!);
      const rootStat = statSync(realContainmentRoot, { bigint: true });
      if (
        options.containmentIdentity &&
        !sameFilesystemIdentity(options.containmentIdentity, identityFromStat(rootStat))
      ) {
        throw new Error("containment root identity changed since scan");
      }
      containmentRootId = { dev: rootStat.dev, ino: rootStat.ino };
    } catch {
      realContainmentRoot = undefined;
      containmentRootId = undefined;
    }
  }

  // Pin the trash root's identity once: moveToTrash compares every move
  // against this value, so a trashDir swapped for a symlink mid-apply fails
  // instead of re-resolving to wherever the attacker pointed it. The dir is
  // created first - a not-yet-existing trash root cannot be canonicalized.
  let trashPin: TrashRootPin | undefined;
  // A trash root that is already a symlink must fail before the pin. realpath
  // would follow it, and the later pin check would then agree with the
  // outside target. The CLI lstats once; this is the check at the remover.
  let trashBlocked = false;
  if (options.trashDir) {
    try {
      let metadata;
      try {
        metadata = lstatSync(options.trashDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        mkdirSync(options.trashDir, { recursive: true, mode: 0o700 });
        metadata = lstatSync(options.trashDir);
      }
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        trashBlocked = true;
      } else {
        const path = realpathSync(options.trashDir);
        const pinned = statSync(path, { bigint: true });
        trashPin = { path, dev: pinned.dev, ino: pinned.ino };
      }
    } catch {
      trashPin = undefined;
      trashBlocked = true;
    }
  }

  // The trash root's own directory entry (made by the caller or above) must
  // be durable before any move into it is reported.
  let trashRootSync: Promise<void> | undefined;
  const syncTrashRootParent = async (trashDir: string) => {
    const pins = await pinDirectories([dirname(trashDir)]);
    try {
      await syncPinned(pins);
    } finally {
      await releasePins(pins);
    }
  };

  const deduplicated = deduplicateNestedEntries(entries);

  await mapPool(
    deduplicated,
    DELETE_CONCURRENCY,
    async (entry, index) => {
      let succeeded = false;
      let parentPins: PinnedDirectory[] = [];
      try {
        // Re-lstat before touching anything: an entry that vanished since
        // validation must report "missing" (rm force:true never complains),
        // and a type flip must not be deleted as the wrong kind.
        const current = lstatSync(entry.path, { bigint: true });
        if (entry.identity && !sameFilesystemIdentity(entry.identity, identityFromStat(current))) {
          throw new Error("candidate identity changed since scan; scan again");
        }
        const nowSymlink = current.isSymbolicLink();
        const nowType = nowSymlink ? "symlink" : current.isDirectory() ? "directory" : "file";
        if (nowSymlink !== entry.isSymlink) {
          throw Object.assign(new Error(`entry symlink state changed since validation`), {
            code: "ESYMLINKCHANGED",
          });
        }
        if (nowType !== entry.entryType) {
          throw Object.assign(new Error(`entry type changed since validation`), {
            code: "ECHANGED",
          });
        }
        try {
          options.onBegin?.(entry, index, deduplicated.length);
        } catch {
          // Reporting failure alone does not determine an operation outcome.
        }
        if (options.isCancelled?.()) return entry;
        // A callback may block or yield to a concurrent path replacement.
        // Compare exact inode values, then run containment checks afterwards.
        const afterBegin = lstatSync(entry.path, { bigint: true });
        if (afterBegin.dev !== current.dev || afterBegin.ino !== current.ino) {
          throw new Error("entry was replaced before the destructive operation");
        }
        let realParent: string | undefined;
        if (containmentRequired) {
          // Fail closed: a supplied root that no longer resolves means the
          // canonical checks cannot run at all - refuse rather than follow.
          if (realContainmentRoot === undefined) {
            throw Object.assign(new Error(`containment root could not be resolved`), {
              code: "EOUTSIDE",
            });
          }
          // Identity pin, not just a path: a renamed-away-and-recreated
          // root resolves to the same spelling but is a different directory.
          const rootNow = (() => {
            try {
              return statSync(realContainmentRoot, { bigint: true });
            } catch {
              return undefined;
            }
          })();
          if (
            containmentRootId === undefined ||
            rootNow === undefined ||
            rootNow.dev !== containmentRootId.dev ||
            rootNow.ino !== containmentRootId.ino
          ) {
            throw Object.assign(new Error(`containment root was replaced mid-apply`), {
              code: "EOUTSIDE",
            });
          }
          // A mount point inside the root is invisible to canonical path
          // checks - the canonical path still spells "inside" - but st_dev
          // exposes it. rm across that boundary would delete a filesystem
          // the scan never covered.
          if (current.dev !== rootNow.dev) {
            throw Object.assign(
              new Error(`candidate sits on a different filesystem than the target`),
              { code: "EOUTSIDE" },
            );
          }
          // Shrink the validate-then-delete race: if an ancestor directory was
          // swapped for a symlink after revalidation, the canonical parent no
          // longer lands under the root - refuse rather than follow.
          realParent = realpathSync(dirname(entry.path));
          if (!isPathWithinRoot(realParent, realContainmentRoot)) {
            throw Object.assign(new Error(`parent resolves outside containment root`), {
              code: "EOUTSIDE",
            });
          }
          if (pathHasProtectedVcsSegment(realParent)) {
            throw Object.assign(new Error("parent resolves inside protected VCS metadata"), {
              code: "EPROTECTED",
            });
          }
        }
        if (process.platform === "linux") {
          // Resolve ancestors without following the leaf. A candidate below a
          // same-device bind mount crosses a boundary even if the candidate
          // itself contains no mounts. Files and links need this check too.
          const mountedPath = join(
            realParent ?? realpathSync(dirname(entry.path)),
            basename(entry.path),
          );
          assertNoMountsWithin(mountedPath, readLinuxMountPoints(), realContainmentRoot);
        }
        if (options.trashDir && options.trashRoot) {
          if (trashBlocked || trashPin === undefined) {
            throw Object.assign(
              new Error("trash directory is not a real directory inside the target"),
              { code: "EOUTSIDE" },
            );
          }
          const moved = await moveToTrash(entry, options.trashDir, options.trashRoot, trashPin);
          let syncError = moved.syncError;
          if (!syncError) {
            try {
              trashRootSync ??= syncTrashRootParent(options.trashDir);
              await trashRootSync;
            } catch (error) {
              syncError = error as Error;
            }
          }
          if (syncError) {
            // Moved, but not durably: keep the destination as evidence and
            // report the entry failed, never a clean move or a silent loss.
            trashMoves.push({ path: entry.path, destination: moved.destination, durable: false });
            throw Object.assign(
              new Error(`moved to ${moved.destination}, but ${syncError.message}`),
              { code: (syncError as NodeJS.ErrnoException).code ?? "EIO" },
            );
          }
          trashMoves.push({ path: entry.path, destination: moved.destination });
        } else {
          // Pin the parent before the mutation; it is synced afterwards.
          parentPins = await pinDirectories([dirname(entry.path)]);
          if (
            entry.isSymlink ||
            (process.platform === "win32" && isReparsePointOrSymlink(entry.path))
          ) {
            try {
              await unlink(entry.path);
            } catch (err) {
              // Windows refuses unlink on dir symlinks/junctions; rmdir removes
              // the link itself. Re-verify the leaf is still a reparse point
              // first - a swap to a real dir must not be removed by the
              // fallback. On POSIX unlink errors propagate with their real code.
              if (process.platform !== "win32" || !isReparsePointOrSymlink(entry.path)) {
                throw err;
              }
              await rmdir(entry.path);
            }
          } else if (nowType === "file") {
            // unlink, not rm: a file swapped for a populated directory in the
            // check->act gap must fail EISDIR rather than recurse into content
            // the scan never saw.
            await unlink(entry.path);
          } else {
            // force stays OFF: swallowing ENOENT would paint a renamed-away
            // entry as deleted while its data lives elsewhere, and a swapped-in
            // replacement as removed. A top-level miss is an honest failure.
            await rm(entry.path, { recursive: true });
            // A path that still exists after a successful rm is an anomaly
            // (recreated mid-delete or exotic fs semantics) - report it,
            // don't claim it.
            if (pathExists(entry.path)) {
              throw Object.assign(new Error(`path still exists after delete`), {
                code: "EBUSY",
              });
            }
          }
          await syncPinned(parentPins);
        }
        succeeded = true;
        deleted.push(entry);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        const error = err instanceof Error ? err.message : String(err);
        failedPaths.push({
          path: entry.path,
          code: classifyFilesystemFailure(code),
          error,
        });
      }

      await releasePins(parentPins);

      try {
        options.onProgress?.(entry, index, deduplicated.length, succeeded);
      } catch {
        // A throwing progress sink must not abort the delete loop.
      }
      return entry;
    },
    options.isCancelled,
  );

  return {
    deleted,
    failedPaths,
    totalBytesFreed: deleted.reduce((sum, e) => checkedBytes(sum, e.estimatedBytes), 0),
    durationMs: Date.now() - startTime,
    ...(options.trashDir ? { trashMoves } : {}),
  };
}

function classifyFilesystemFailure(code: string | undefined): PathFailure["code"] {
  // err.code is authoritative - a path literally containing "ENOENT" must not
  // shadow the real failure class. Non-errno throws (plain Errors from the
  // trash escape checks) carry no code and land in filesystem_error.
  if (code === "ENOENT") return "missing";
  if (code === "EACCES" || code === "EPERM") return "permission_denied";
  if (code === "EBUSY") return "busy";
  if (code === "EOUTSIDE") return "outside_target";
  if (code === "EPROTECTED") return "protected_path";
  if (code === "ECHANGED") return "changed_entry_type";
  if (code === "ESYMLINKCHANGED") return "changed_symlink_state";
  return "filesystem_error";
}
