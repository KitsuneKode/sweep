import { randomUUID } from "node:crypto";
import {
  type BigIntStats,
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ApplyOutcome, ApplyReport, ScanPlan } from "@kitsunekode/sweep-protocol";
import { checkPosixTrust, sweepConfigDir, type PosixTrustIssue } from "./config.js";
import { ApplyRefusedError, GuardrailError } from "./guardrails.js";
import { assertPlanResources } from "./resource-budget.js";
import { resolveSelectedCandidates } from "./planner.js";

/** Read ceiling for one journal. Schema-1 writers allowed 64 MiB. */
const MAX_READ_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 64 * 1024;
const MAX_ID = 256;
/** Two absolute paths (journal and target, each JSON-escaped) plus fixed fields. */
const MAX_OWNER_BYTES = 64 * 1024;
export const APPLY_JOURNAL_SCHEMA_VERSION = 2;
export const APPLY_JOURNAL_RETENTION = Object.freeze({
  maxFiles: 64,
  /** Aggregate bytes, including the full reservation of the next session. One
   * session's reservation is also bounded by this value. */
  maxTotalBytes: 64 * 1024 * 1024,
  /** Directory entries an inventory reads before it stops and reports truncation. */
  maxEnumerated: 256,
  /** Journal bytes one inventory parses; larger remainders stay unparsed and protected. */
  maxParseBytes: 64 * 1024 * 1024,
  completeFilesKept: 16,
  completeMaxAgeMs: 30 * 24 * 60 * 60 * 1000,
});

function trustReason(issue: PosixTrustIssue | "unsafe_directory"): string {
  return issue === "other_user"
    ? "is owned by another user"
    : issue === "world_writable"
      ? "is world-writable"
      : issue === "unsafe_directory"
        ? "is not a real directory"
        : "is group-writable by another group";
}

/** Create (if needed) and verify a private directory. Durability of the new
 * entries is established separately, before any journal is armed. */
function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const meta = lstatSync(path);
  if (!meta.isDirectory() || meta.isSymbolicLink()) {
    throw new GuardrailError(`Unsafe apply journal directory: ${path}`);
  }
  const trustIssue = checkPosixTrust(meta);
  if (trustIssue === "other_user") {
    throw new GuardrailError(`Unsafe apply journal directory: ${path} is owned by another user`);
  }
  if (trustIssue !== null) {
    throw new GuardrailError(
      `Unsafe apply journal directory: ${path} ${trustReason(trustIssue)}; tighten permissions with \`chmod 700\` (or \`chmod go-w\`)`,
    );
  }
}

const ANCESTRY_MARKER = ".ancestry-durable";

/** The config root's own directory entry, and any ancestors an earlier
 * attempt created, must be durable before a journal can be armed. Whether
 * that holds is sticky state, not "did this call create it": a failed or
 * crashed first attempt leaves the directory behind unsynced. Until the
 * marker exists, every apply re-syncs the ancestry (each directory up to and
 * including the first one this user does not own) and refuses on failure.
 * The marker is written and synced only after those syncs succeed. */
function ensureConfigAncestryDurable(root: string): void {
  const marker = join(root, ANCESTRY_MARKER);
  try {
    const meta = lstatSync(marker);
    if (meta.isFile() && !meta.isSymbolicLink()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const uid = process.getuid?.();
  let dir = dirname(root);
  while (true) {
    syncDirectory(dir);
    const parent = dirname(dir);
    if (parent === dir || uid === undefined || lstatSync(dir).uid !== uid) break;
    dir = parent;
  }
  let fd: number | undefined;
  try {
    fd = openSync(
      marker,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fsyncSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  syncDirectory(root);
}

/** Directory fsync makes entry creation, rename and unlink durable. Windows
 * cannot open a directory through Node's POSIX API and skips it; NTFS
 * journals metadata, and file data still reaches FlushFileBuffers through
 * fsync. On macOS Bun's fsync is plain fsync(2), not F_FULLFSYNC: a drive
 * cache can still lose acknowledged writes on power loss (documented). */
function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  // Follows a symlinked ancestor (a dotfile-managed ~/.config): the entry
  // lives in the resolved directory, which is what must be synced.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written === 0) throw new Error("Short apply journal write");
    offset += written;
  }
}

function line(record: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(record)}\n`);
}

export interface ApplyJournalInventoryEntry {
  path: string;
  size: number;
  mtimeMs: number;
  device: string;
  inode: string;
  health: ApplyJournalHealth | "unreadable";
  complete: boolean;
  armed: boolean;
  referenced: boolean;
  stale: boolean;
  /** Committed, but with outcomes the writer recorded as unknown. */
  uncertain: boolean;
  parseError?: string;
}

export interface ApplyJournalInventory {
  entries: ApplyJournalInventoryEntry[];
  totalBytes: number;
  healthy: number;
  incomplete: number;
  torn: number;
  invalid: number;
  unsupported: number;
  unreadable: number;
  stale: number;
  referenced: number;
  /** Committed journals holding outcomes of unknown durability. */
  uncertain: number;
  /** More directory entries exist than one inventory reads. */
  truncated: boolean;
  /** The apply lock is held but its owner record is empty or unreadable; no
   * journal can be proven unreferenced, so none is prunable. */
  lockOwnerUnknown: boolean;
}

function applyJournalsDir(): string {
  return join(sweepConfigDir(), "journals");
}

function emptyInventory(): ApplyJournalInventory {
  return {
    entries: [],
    totalBytes: 0,
    healthy: 0,
    incomplete: 0,
    torn: 0,
    invalid: 0,
    unsupported: 0,
    unreadable: 0,
    stale: 0,
    referenced: 0,
    uncertain: 0,
    truncated: false,
    lockOwnerUnknown: false,
  };
}

/** Read-only inventory of apply journals. Every entry in the private journal
 * directory counts toward retention, including malformed or non-journal
 * entries; otherwise a foreign file could bypass the bound by naming itself
 * differently. Work is bounded: at most `maxEnumerated` names are read and at
 * most `maxParseBytes` of journal content parsed; the rest stays protected. */
export function inspectApplyJournals(): ApplyJournalInventory {
  const dir = applyJournalsDir();
  const names: string[] = [];
  let truncated = false;
  let handle;
  try {
    handle = opendirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyInventory();
    throw error;
  }
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      if (names.length >= APPLY_JOURNAL_RETENTION.maxEnumerated) {
        truncated = true;
        break;
      }
      names.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
  const lock = readApplyLockStatus();
  const lockOwnerUnknown = lock.held && lock.owner === undefined;
  const referencedPath = lock.owner ? resolve(lock.owner.journalPath) : undefined;
  const referencedIdentity = lock.owner?.journalIdentity;
  const entries: ApplyJournalInventoryEntry[] = [];
  const parseQueue: Array<{ entry: ApplyJournalInventoryEntry; name: string }> = [];
  for (const name of names.sort()) {
    const path = join(dir, name);
    const referenced = referencedPath !== undefined && resolve(path) === referencedPath;
    try {
      const meta = lstatSync(path, { bigint: true });
      const entry: ApplyJournalInventoryEntry = {
        path,
        size: Number(meta.size),
        mtimeMs: Number(meta.mtimeMs),
        device: String(meta.dev),
        inode: String(meta.ino),
        health: "invalid",
        complete: false,
        armed: false,
        referenced:
          referenced ||
          (referencedIdentity?.device === String(meta.dev) &&
            referencedIdentity.inode === String(meta.ino)),
        stale: false,
        uncertain: false,
        parseError: "not a regular apply journal file",
      };
      entries.push(entry);
      if (meta.isFile() && !meta.isSymbolicLink() && name.endsWith(".jsonl"))
        parseQueue.push({ entry, name });
    } catch (error) {
      entries.push({
        path,
        size: 0,
        mtimeMs: 0,
        device: "0",
        inode: "0",
        health: "unreadable",
        complete: false,
        armed: false,
        referenced,
        stale: false,
        uncertain: false,
        parseError: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // Smallest first: the parse budget then covers as many journals as it can.
  parseQueue.sort((a, b) => a.entry.size - b.entry.size || (a.name < b.name ? -1 : 1));
  let parseBudget = APPLY_JOURNAL_RETENTION.maxParseBytes;
  for (const { entry } of parseQueue) {
    if (entry.size > parseBudget) {
      entry.health = "unreadable";
      entry.parseError = "not inspected: journal inventory parse budget exhausted";
      continue;
    }
    parseBudget -= entry.size;
    try {
      const report = recoverApplyJournal(entry.path, { lock, maxBytes: parseBudget + entry.size });
      entry.health = report.health;
      entry.complete = report.complete;
      entry.armed = report.armed;
      entry.uncertain = report.uncertain > 0;
      // A session-ID match is a reference too, whatever path the owner spelled.
      if (report.activeSession) entry.referenced = true;
      entry.stale =
        !report.complete && entry.referenced && report.activeSession?.processStatus === "not_found";
      if (report.parseError) entry.parseError = report.parseError;
      else delete entry.parseError;
    } catch (error) {
      entry.health = "unreadable";
      entry.parseError = error instanceof Error ? error.message : String(error);
    }
  }
  const count = (health: ApplyJournalInventoryEntry["health"]) =>
    entries.filter((entry) => entry.health === health).length;
  return {
    entries,
    totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    healthy: count("healthy"),
    incomplete: count("incomplete"),
    torn: count("torn"),
    invalid: count("invalid"),
    unsupported: count("unsupported"),
    unreadable: count("unreadable"),
    stale: entries.filter((entry) => entry.stale).length,
    referenced: entries.filter((entry) => entry.referenced).length,
    uncertain: entries.filter((entry) => entry.uncertain).length,
    truncated,
    lockOwnerUnknown,
  };
}

export interface ApplyJournalPruneResult {
  removed: string[];
  kept: string[];
  errors: Array<{ path: string; error: string }>;
}

/** Retention for forensic state; the caller must hold the apply lock. Only
 * healthy, complete (committed), trusted, unreferenced journals are removable.
 * Incomplete, unknown, torn, invalid, untrusted, unsupported, unreadable,
 * uninspected or lock-referenced journals are never pruned automatically. */
function pruneWhileLocked(now: number): ApplyJournalPruneResult {
  const inventory = inspectApplyJournals();
  const kept = inventory.entries.map((entry) => entry.path);
  if (inventory.lockOwnerUnknown)
    return {
      removed: [],
      kept,
      errors: [
        {
          path: join(sweepConfigDir(), "apply.lock"),
          error: "apply lock owner is unreadable; retention skipped",
        },
      ],
    };
  const healthy = inventory.entries
    .filter(
      (entry) =>
        entry.health === "healthy" && entry.complete && !entry.referenced && !entry.uncertain,
    )
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const removable = new Map<string, ApplyJournalInventoryEntry>();
  healthy.forEach((entry, index) => {
    if (
      index >= APPLY_JOURNAL_RETENTION.completeFilesKept ||
      now - entry.mtimeMs > APPLY_JOURNAL_RETENTION.completeMaxAgeMs
    )
      removable.set(entry.path, entry);
  });
  let totalBytes =
    inventory.totalBytes - [...removable.values()].reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of [...healthy].reverse()) {
    if (totalBytes <= APPLY_JOURNAL_RETENTION.maxTotalBytes) break;
    if (!removable.has(entry.path)) {
      removable.set(entry.path, entry);
      totalBytes -= entry.size;
    }
  }
  const removed: string[] = [];
  const errors: Array<{ path: string; error: string }> = [];
  for (const entry of removable.values()) {
    try {
      const current = lstatSync(entry.path, { bigint: true });
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        String(current.dev) !== entry.device ||
        String(current.ino) !== entry.inode ||
        Number(current.size) !== entry.size ||
        Number(current.mtimeMs) !== entry.mtimeMs
      )
        throw new Error("journal changed before retention prune");
      unlinkSync(entry.path);
      removed.push(entry.path);
    } catch (error) {
      errors.push({
        path: entry.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (removed.length > 0) {
    try {
      syncDirectory(applyJournalsDir());
    } catch (error) {
      errors.push({
        path: applyJournalsDir(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { removed, kept: kept.filter((path) => !removed.includes(path)), errors };
}

/** Prune retention-eligible journals as a maintenance session holding the
 * apply lock, so no apply can publish or reference a journal meanwhile. */
export function pruneApplyJournals(now = Date.now()): ApplyJournalPruneResult {
  const root = sweepConfigDir();
  privateDirectory(root);
  privateDirectory(join(root, "journals"));
  const sessionId = randomUUID();
  const held = acquireApplyLock(root, {
    sessionId,
    pid: process.pid,
    // Maintenance references no journal; this path never names one.
    journalPath: join(root, "apply.lock", "retention"),
    targetDir: root,
  });
  try {
    return pruneWhileLocked(now);
  } finally {
    held.release();
  }
}

/** Retention and capacity admission run under the apply lock, before the
 * journal is published. `reservation` is the full upper bound of the new
 * journal, so a session that is admitted cannot push the inventory over its
 * cap however it completes. */
function admitJournalWhileLocked(reservation: number): void {
  pruneWhileLocked(Date.now());
  const inventory = inspectApplyJournals();
  if (
    inventory.truncated ||
    inventory.entries.length + 1 > APPLY_JOURNAL_RETENTION.maxFiles ||
    inventory.totalBytes + reservation > APPLY_JOURNAL_RETENTION.maxTotalBytes
  ) {
    throw new ApplyRefusedError(
      `Apply journal inventory cannot admit this session (${inventory.entries.length}${inventory.truncated ? "+" : ""} files, ${inventory.totalBytes} bytes, ${reservation} bytes reserved; limits ${APPLY_JOURNAL_RETENTION.maxFiles} files, ${APPLY_JOURNAL_RETENTION.maxTotalBytes} bytes). Inspect incomplete or unknown journals with sweep recover; sweep never deletes them automatically. Nothing removed by this request.`,
      "journal_retention_exceeded",
    );
  }
}

interface LockOwner {
  sessionId: string;
  pid: number;
  journalPath: string;
  targetDir: string;
}

interface HeldLock {
  /** Release only the lock this process created; never a replaced one. */
  release(): void;
}

function acquireApplyLock(root: string, owner: LockOwner): HeldLock {
  const lock = join(root, "apply.lock");
  const ownerRecord = Buffer.from(JSON.stringify(owner));
  // Readers refuse a larger record; never write one they would call unreadable.
  if (ownerRecord.length > MAX_OWNER_BYTES)
    throw new ApplyRefusedError(
      `The apply lock owner record would be ${ownerRecord.length} bytes, over its ${MAX_OWNER_BYTES}-byte bound. Use shorter config and target paths. Nothing removed by this request.`,
      "resource_limit_exceeded",
    );
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ApplyRefusedError(
        `Another apply or an unresolved crashed session holds the apply lock: ${lock}. Inspect its journal before retrying. Nothing removed by this request.`,
        "apply_busy",
      );
    }
    throw error;
  }
  const ownedLock = lstatSync(lock, { bigint: true });
  const held: HeldLock = {
    release() {
      try {
        const current = lstatSync(lock, { bigint: true });
        if (
          current.isSymbolicLink() ||
          current.dev !== ownedLock.dev ||
          current.ino !== ownedLock.ino
        )
          return;
        // Never recursively remove a replaced or occupied lock directory.
        try {
          unlinkSync(join(lock, "owner.json"));
        } catch (error) {
          // Creation can fail before owner.json exists; the owned empty lock
          // must still be released. Other errors leave it for inspection.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        rmdirSync(lock);
      } catch {
        /* Leave an uncertain lock for inspection. */
        return;
      }
      try {
        // A release lost to power loss reappears as a held lock: conservative.
        syncDirectory(root);
      } catch {
        /* The lock is gone in this boot; durability of its removal is best effort. */
      }
    },
  };
  try {
    const fd = openSync(join(lock, "owner.json"), "wx", 0o600);
    try {
      writeAll(fd, ownerRecord);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(lock);
    syncDirectory(root);
  } catch (error) {
    held.release();
    throw error;
  }
  return held;
}

export interface ApplySession {
  journalPath: string;
  /** Commit the terminal receipt. Throws when the commit cannot be made
   * durable; the session then stays locked and recovers as unknown. */
  finish(report: ApplyReport): void;
  close(): void;
}

/** `unknown` is written only for a trash move whose rename happened but whose
 * directories could not be synced: its `trash_move` keeps the destination. */
type JournalStatus = "removed" | "failed" | "unattempted" | "trash" | "covered" | "unknown";
type JournalTrashMove = { path: string; destination: string; durable?: false };

/** All CLI applies sharing a config directory serialize, including overlapping
 * scan roots. Stale locks are never guessed safe: a detached native child may
 * outlive its host. External filesystem writers do not participate in this lock.
 *
 * Commit protocol: intent → candidates → armed, fsynced before any mutation;
 * outcomes → fsync → receipt → fsync → commit → fsync → lock release. A
 * receipt without its commit record is provisional and never reads as
 * complete, and a journal the lock still references never reads as complete. */
export function beginApplySession(plan: ScanPlan, engine: string, trashDir?: string): ApplySession {
  assertPlanResources(plan);
  const selected = resolveSelectedCandidates(plan);
  const root = sweepConfigDir();
  privateDirectory(root);
  ensureConfigAncestryDurable(root);
  const journals = join(root, "journals");
  // Its entry in root becomes durable through the root sync that the lock
  // acquisition performs before the journal is armed.
  privateDirectory(journals);
  const sessionId = randomUUID();
  const journalPath = join(journals, `${Date.now()}-${sessionId}.jsonl`);
  const createdAt = new Date().toISOString();

  const prefix: Buffer[] = [
    line({ type: "journal", schema: APPLY_JOURNAL_SCHEMA_VERSION, sessionId, createdAt }),
    line({
      type: "intent",
      schema: APPLY_JOURNAL_SCHEMA_VERSION,
      sessionId,
      targetDir: plan.targetDir,
      engine,
      trashDir,
      createdAt,
    }),
    ...selected.map((candidate) =>
      line({
        type: "candidate",
        sessionId,
        candidateId: candidate.id,
        path: candidate.path,
        identity: candidate.identity,
      }),
    ),
    line({ type: "armed", sessionId, selectedCount: selected.length }),
  ];
  // Upper bound of every completion record, from the worst case of each field.
  const longestId = selected.reduce(
    (longest, candidate) =>
      JSON.stringify(candidate.id).length > JSON.stringify(longest).length ? candidate.id : longest,
    "",
  );
  let reservation = prefix.reduce((sum, data) => sum + data.length, 0);
  for (const candidate of selected) {
    reservation += line({
      type: "outcome",
      sessionId,
      candidateId: candidate.id,
      status: "unattempted",
      coveredBy: longestId,
    }).length;
    if (trashDir)
      // The trash layout is trashDir/relative(target, path)[-suffix][/payload];
      // the relative path is a suffix of the candidate path.
      reservation += line({
        type: "trash_move",
        sessionId,
        path: candidate.path,
        destination: `${trashDir}/${candidate.path}-511/payload`,
        durable: false,
      }).length;
  }
  const receiptId = randomUUID();
  reservation +=
    line({
      type: "receipt",
      schema: APPLY_JOURNAL_SCHEMA_VERSION,
      sessionId,
      receiptId,
      selectedCount: selected.length,
      outcomeCount: selected.length,
      stopped: false,
      createdAt,
    }).length + line({ type: "commit", sessionId, receiptId }).length;
  if (reservation > APPLY_JOURNAL_RETENTION.maxTotalBytes)
    throw new ApplyRefusedError(
      `This selection needs a ${reservation}-byte apply journal, over the ${APPLY_JOURNAL_RETENTION.maxTotalBytes}-byte journal bound. Apply a smaller selection. Nothing removed by this request.`,
      "journal_retention_exceeded",
    );

  // The lock is taken first: retention, admission and publication all happen
  // while it is held, so no other process can prune or admit meanwhile.
  const held = acquireApplyLock(root, {
    sessionId,
    pid: process.pid,
    journalPath,
    targetDir: plan.targetDir,
  });
  let fd: number | undefined;
  let bytes = 0;
  let finished = false;
  let completionStarted = false;
  let closed = false;
  const append = (data: Buffer) => {
    if (fd === undefined) throw new Error("Apply journal is closed");
    if (data.length > MAX_LINE || bytes + data.length > reservation)
      throw new GuardrailError("Apply journal record exceeds its admitted reservation");
    writeAll(fd, data);
    bytes += data.length;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    if (fd !== undefined) {
      const handle = fd;
      fd = undefined;
      try {
        closeSync(handle);
      } catch {
        // Keep the lock if closing the journal has an uncertain result.
        return;
      }
    }
    if (!finished && completionStarted) {
      // A terminal receipt whose write/fsync result is uncertain must keep its
      // owner evidence locked. Releasing here would let a fresh apply treat a
      // possibly torn completion as ordinary crash-free state.
      return;
    }
    held.release();
  };
  try {
    admitJournalWhileLocked(reservation);
    fd = openSync(
      journalPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    for (const data of prefix) append(data);
    fsyncSync(fd);
    syncDirectory(journals);
    return {
      journalPath,
      finish(report) {
        if (finished || completionStarted)
          throw new Error("Apply journal completion already attempted");
        // From here any failure leaves the session locked and its outcome
        // unknown: the backend already ran.
        completionStarted = true;
        const statuses = journalStatuses(selected, report, plan.targetDir, trashDir);
        for (const outcome of statuses.outcomes)
          append(line({ type: "outcome", sessionId, ...outcome }));
        for (const move of statuses.trashMoves)
          append(line({ type: "trash_move", sessionId, ...move }));
        // Outcomes must be durable before the receipt, and the receipt before
        // its commit record. A receipt is only provisional evidence until the
        // commit record follows a successful sync.
        fsyncSync(fd!);
        append(
          line({
            type: "receipt",
            schema: APPLY_JOURNAL_SCHEMA_VERSION,
            sessionId,
            receiptId,
            selectedCount: selected.length,
            outcomeCount: statuses.outcomes.length,
            stopped: report.interrupted === true,
            createdAt: new Date().toISOString(),
          }),
        );
        fsyncSync(fd!);
        append(line({ type: "commit", sessionId, receiptId }));
        fsyncSync(fd!);
        finished = true;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/** Translate an engine report into journal outcomes, certifying physical
 * removal only from evidence for that exact candidate. A covered selection
 * stays `covered` (it may have moved out of the removed parent first); a
 * selection inside a failed recursive removal stays `failed` with the
 * operation it sat inside. Any inconsistency throws: the receipt is then
 * never committed. */
function journalStatuses(
  selected: ReturnType<typeof resolveSelectedCandidates>,
  report: ApplyReport,
  targetDir: string,
  trashDir: string | undefined,
): {
  outcomes: Array<{ candidateId: string; status: JournalStatus; coveredBy?: string }>;
  trashMoves: JournalTrashMove[];
} {
  const byId = new Map(selected.map((candidate) => [candidate.id, candidate]));
  if (
    !Array.isArray(report.outcomes) ||
    report.outcomes.length !== byId.size ||
    report.targetDir !== targetDir
  )
    throw new Error("Apply report does not account for every journal intent");
  const reported = new Map<string, ApplyOutcome>();
  for (const outcome of report.outcomes) {
    if (
      typeof outcome?.candidateId !== "string" ||
      !byId.has(outcome.candidateId) ||
      reported.has(outcome.candidateId) ||
      typeof outcome.status !== "string" ||
      !["deleted", "failed", "covered", "unattempted"].includes(outcome.status) ||
      (outcome.coveredBy !== undefined && typeof outcome.coveredBy !== "string")
    )
      throw new Error("Invalid apply journal outcome");
    reported.set(outcome.candidateId, outcome);
  }
  for (const outcome of reported.values()) {
    const target = outcome.coveredBy === undefined ? undefined : reported.get(outcome.coveredBy);
    const valid =
      outcome.status === "covered"
        ? target !== undefined && target.status === "deleted" && target !== outcome
        : outcome.status === "failed"
          ? outcome.coveredBy === undefined ||
            (target !== undefined &&
              target !== outcome &&
              target.status === "failed" &&
              target.coveredBy === undefined)
          : outcome.coveredBy === undefined;
    if (!valid) throw new Error("Apply report coverage is inconsistent");
  }
  const moves = report.trashMoves ?? [];
  if (!Array.isArray(moves) || (!trashDir && moves.length > 0))
    throw new Error("Apply report has trash moves outside trash mode");
  // A durable move belongs to exactly one deleted selection. A non-durable
  // move (renamed, then a directory sync failed) belongs to exactly one failed
  // operation, which the journal then records as unknown with its destination.
  const durableMoves = new Map<string, number>();
  const uncertainMoves = new Map<string, string>();
  for (const move of moves) {
    if (
      typeof move?.path !== "string" ||
      typeof move.destination !== "string" ||
      (move.durable !== undefined && move.durable !== false)
    )
      throw new Error("Invalid trash move in apply report");
    if (move.durable === false) {
      if (uncertainMoves.has(move.path)) throw new Error("Duplicate non-durable trash move");
      uncertainMoves.set(move.path, move.destination);
    } else durableMoves.set(move.path, (durableMoves.get(move.path) ?? 0) + 1);
  }
  const trashMoves: JournalTrashMove[] = [];
  const statuses = new Map<string, JournalStatus>();
  for (const candidate of selected) {
    const outcome = reported.get(candidate.id)!;
    let status: JournalStatus =
      outcome.status === "deleted" ? (trashDir ? "trash" : "removed") : outcome.status;
    if (status === "trash") {
      const remaining = durableMoves.get(candidate.path) ?? 0;
      if (remaining === 0) throw new Error("Moved selection has no trash move record");
      durableMoves.set(candidate.path, remaining - 1);
    } else if (
      status === "failed" &&
      outcome.coveredBy === undefined &&
      uncertainMoves.has(candidate.path)
    ) {
      status = "unknown";
      trashMoves.push({
        path: candidate.path,
        destination: uncertainMoves.get(candidate.path)!,
        durable: false,
      });
      uncertainMoves.delete(candidate.path);
    }
    statuses.set(candidate.id, status);
  }
  if (uncertainMoves.size > 0 || [...durableMoves.values()].some((remaining) => remaining !== 0))
    throw new Error("Trash move does not match a moved selection");
  for (const move of moves)
    if (move.durable !== false) trashMoves.push({ path: move.path, destination: move.destination });
  return {
    outcomes: selected.map((candidate) => {
      const outcome = reported.get(candidate.id)!;
      const status = statuses.get(candidate.id)!;
      return {
        candidateId: candidate.id,
        status,
        ...(outcome.coveredBy !== undefined ? { coveredBy: outcome.coveredBy } : {}),
      };
    }),
    trashMoves,
  };
}

export interface ApplyLockStatus {
  held: boolean;
  lockPath: string;
  ageMs?: number;
  owner?: {
    sessionId: string;
    pid: number;
    journalPath: string;
    targetDir: string;
    /** File identity of `journalPath` when it exists; aliases match by this. */
    journalIdentity?: { device: string; inode: string };
  };
  processStatus?: "running" | "not_found" | "unknown";
  detail?: string;
}

/** A diagnostic observation, never permission to remove a lock. PIDs may be
 * reused and a native child may outlive the host recorded in owner.json. */
export function readApplyLockStatus(): ApplyLockStatus {
  const lockPath = join(sweepConfigDir(), "apply.lock");
  let meta;
  try {
    meta = lstatSync(lockPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { held: false, lockPath };
    return { held: true, lockPath, detail: "Cannot inspect apply lock" };
  }
  const status: ApplyLockStatus = {
    held: true,
    lockPath,
    ageMs: Math.max(0, Date.now() - Number(meta.mtimeMs)),
  };
  if (!meta.isDirectory() || meta.isSymbolicLink())
    return { ...status, detail: "Unsafe apply lock directory" };
  let fd: number | undefined;
  try {
    const ownerPath = join(lockPath, "owner.json");
    const before = lstatSync(ownerPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) throw new Error("unsafe owner file");
    fd = openSync(
      ownerPath,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    const ownerMeta = fstatSync(fd, { bigint: true });
    if (
      ownerMeta.dev !== before.dev ||
      ownerMeta.ino !== before.ino ||
      ownerMeta.size > BigInt(MAX_OWNER_BYTES)
    )
      throw new Error("owner file changed or oversized");
    const bytes = Buffer.alloc(Number(ownerMeta.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw new Error("short owner read");
      offset += n;
    }
    const current = lstatSync(lockPath, { bigint: true });
    if (current.dev !== meta.dev || current.ino !== meta.ino || current.isSymbolicLink())
      throw new Error("lock changed");
    const owner = JSON.parse(bytes.toString("utf8"));
    if (
      typeof owner?.sessionId !== "string" ||
      owner.sessionId.length > 64 ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      owner.pid > 0x7fffffff ||
      typeof owner.journalPath !== "string" ||
      !isAbsolute(owner.journalPath) ||
      typeof owner.targetDir !== "string" ||
      !isAbsolute(owner.targetDir)
    )
      throw new Error("invalid owner record");
    status.owner = {
      sessionId: owner.sessionId,
      pid: owner.pid,
      journalPath: owner.journalPath,
      targetDir: owner.targetDir,
    };
    try {
      const journal = lstatSync(owner.journalPath, { bigint: true });
      if (journal.isFile() && !journal.isSymbolicLink())
        status.owner.journalIdentity = { device: String(journal.dev), inode: String(journal.ino) };
    } catch {
      /* Not created yet, or unreadable: session ID and path still match. */
    }
    try {
      process.kill(owner.pid, 0);
      status.processStatus = "running";
    } catch (error) {
      status.processStatus =
        (error as NodeJS.ErrnoException).code === "ESRCH" ? "not_found" : "unknown";
    }
    return status;
  } catch {
    return { ...status, detail: "Apply owner record unavailable or invalid" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export type ApplyJournalHealth = "healthy" | "incomplete" | "torn" | "invalid" | "unsupported";
export type RecoveredApplyOutcomeStatus = ApplyOutcome["status"] | "removed" | "trash" | "unknown";

export interface RecoveredApplyJournal {
  journalPath: string;
  targetDir: string;
  /** A committed receipt the apply lock no longer references. Only then are
   * candidate statuses established outcomes. */
  complete: boolean;
  armed: boolean;
  /** none: no terminal receipt; provisional: a receipt without its commit
   * record (its sync may not have finished); committed: receipt and commit. */
  receipt: "none" | "provisional" | "committed";
  schemaVersion?: number;
  health: ApplyJournalHealth;
  parseError?: string;
  /** Set when the file or its directory is writable or owned by others. */
  trustIssue?: JournalTrustIssue;
  sessionId?: string;
  receiptId?: string;
  stopped?: boolean;
  activeSession?: { pid: number; processStatus: "running" | "not_found" | "unknown" };
  /** The apply lock is held but its owner is unreadable: it may reference this journal. */
  lockOwnerUnknown?: boolean;
  candidates: Array<{
    candidateId: string;
    path: string;
    status: RecoveredApplyOutcomeStatus;
    /** For covered outcomes, the removal that contained this selection; for a
     * failed one, the failed recursive removal it sat inside. */
    coveredBy?: string;
    /** An uncommitted record, never authority to retry or restore. */
    recordedStatus?: RecoveredApplyOutcomeStatus;
  }>;
  /** Uncommitted move records from an incomplete journal, for inspection only. */
  recordedTrashMoves?: Array<{ path: string; destination: string; durable?: false }>;
  /** Committed moves. `durable: false` marks a payload that reached its
   * destination but whose directories could not be synced. */
  trashMoves: Array<{ path: string; destination: string; durable?: false }>;
  /** Committed outcomes the writer itself recorded as unknown (a trash move
   * whose durability could not be established). Never prunable. */
  uncertain: number;
}

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 80;
}
function boundedString(value: unknown, max = MAX_LINE): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
function absolutePath(value: unknown): value is string {
  return boundedString(value) && isAbsolute(value);
}
function exactCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface RecordedOutcome {
  status: RecoveredApplyOutcomeStatus;
  coveredBy?: string;
}

/** Read bounded records from one regular pinned handle. Never executes paths,
 * releases locks, restores payloads or retries an operation from a journal.
 * Structural damage is reported as invalid/torn/unsupported instead of being
 * interpreted as success or crashing the read-only recovery command. Every
 * field is type-checked exactly; nothing is coerced. */
export function recoverApplyJournal(
  path: string,
  options: { lock?: ApplyLockStatus; maxBytes?: number } = {},
): RecoveredApplyJournal {
  const maxBytes = Math.min(options.maxBytes ?? MAX_READ_BYTES, MAX_READ_BYTES);
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n)
    throw new GuardrailError("Journal must be a regular private file");
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const meta = fstatSync(fd, { bigint: true });
    if (
      !meta.isFile() ||
      meta.dev !== before.dev ||
      meta.ino !== before.ino ||
      meta.size > BigInt(maxBytes)
    )
      throw new GuardrailError("Invalid or oversized apply journal");
    const trustIssue = journalTrustIssue(path, meta);

    let targetDir = "";
    let trashMode = false;
    let armed = false;
    let receiptSeen = false;
    let commitSeen = false;
    let schemaVersion: number | undefined;
    let sessionId: string | undefined;
    let receiptId: string | undefined;
    let stopped: boolean | undefined;
    let recordCount = 0;
    let health: ApplyJournalHealth = "incomplete";
    let parseError: string | undefined;
    let count = 0;
    const candidates = new Map<string, RecoveredApplyJournal["candidates"][number]>();
    const outcomes = new Map<string, RecordedOutcome>();
    const trashMoves: RecoveredApplyJournal["trashMoves"] = [];

    const fail = (reason: string, kind: ApplyJournalHealth = "invalid") => {
      if (parseError) return;
      parseError = reason;
      health = kind;
    };
    const matchingSession = (r: Record<string, unknown>) =>
      schemaVersion === 1 || (sessionId !== undefined && r.sessionId === sessionId);

    /** Receipt consistency: every outcome present, coverage pointing at a
     * real completed (or failed) operation, trash outcomes matched one-to-one
     * by move records. */
    const receiptConsistent = (): boolean => {
      if (outcomes.size !== candidates.size) return false;
      const pendingMoves = new Map<string, number>();
      const pendingUncertain = new Map<string, number>();
      for (const move of trashMoves) {
        const pending = move.durable === false ? pendingUncertain : pendingMoves;
        pending.set(move.path, (pending.get(move.path) ?? 0) + 1);
      }
      for (const [candidateId, outcome] of outcomes) {
        const target =
          outcome.coveredBy === undefined ? undefined : outcomes.get(outcome.coveredBy);
        if (outcome.coveredBy === candidateId) return false;
        if (outcome.status === "covered") {
          if (!target || (target.status !== "removed" && target.status !== "trash")) return false;
        } else if (outcome.status === "failed") {
          if (
            outcome.coveredBy !== undefined &&
            (!target ||
              (target.status !== "failed" && target.status !== "unknown") ||
              target.coveredBy !== undefined)
          )
            return false;
        } else if (outcome.coveredBy !== undefined) return false;
        if (outcome.status === "removed" && trashMode) return false;
        if (outcome.status === "trash" || outcome.status === "unknown") {
          // unknown is only ever a trash move with uncertain durability.
          if (!trashMode) return false;
          const pending = outcome.status === "trash" ? pendingMoves : pendingUncertain;
          const path = candidates.get(candidateId)!.path;
          const remaining = pending.get(path) ?? 0;
          if (remaining === 0) return false;
          pending.set(path, remaining - 1);
        }
      }
      return [...pendingMoves.values(), ...pendingUncertain.values()].every(
        (remaining) => remaining === 0,
      );
    };

    const consume = (text: string) => {
      if (parseError) return;
      let record: unknown;
      try {
        record = JSON.parse(text);
      } catch {
        fail("Invalid JSON in apply journal record");
        return;
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        fail("Invalid apply journal record");
        return;
      }
      const r = record as Record<string, unknown>;
      recordCount++;
      if (commitSeen || (receiptSeen && schemaVersion === 1)) {
        fail("Records after journal terminal receipt");
        return;
      }
      if (receiptSeen && r.type !== "commit") {
        fail("Records after journal terminal receipt");
        return;
      }

      if (r.type === "journal") {
        if (
          recordCount !== 1 ||
          schemaVersion !== undefined ||
          !validSessionId(r.sessionId) ||
          typeof r.schema !== "number" ||
          !Number.isSafeInteger(r.schema) ||
          r.schema < 1
        ) {
          fail("Invalid journal schema header");
          return;
        }
        schemaVersion = r.schema;
        sessionId = r.sessionId;
        if (schemaVersion !== APPLY_JOURNAL_SCHEMA_VERSION) {
          fail(`Unsupported apply journal schema ${schemaVersion}`, "unsupported");
        }
        return;
      }

      if (r.type === "intent") {
        if (targetDir || armed || candidates.size > 0) {
          fail("Invalid journal intent");
          return;
        }
        if (schemaVersion === undefined) {
          if (recordCount !== 1 || r.version !== 1) {
            fail("Missing or unsupported journal schema header");
            return;
          }
          schemaVersion = 1;
        }
        if (
          (schemaVersion === 1 && r.version !== 1) ||
          (schemaVersion === 2 && r.schema !== 2) ||
          !validSessionId(r.sessionId) ||
          (schemaVersion === 2 && r.sessionId !== sessionId) ||
          !absolutePath(r.targetDir) ||
          (r.engine !== undefined && !boundedString(r.engine, MAX_ID)) ||
          (r.trashDir !== undefined && !absolutePath(r.trashDir))
        ) {
          fail("Invalid journal intent");
          return;
        }
        if (schemaVersion === 1) sessionId = r.sessionId;
        targetDir = r.targetDir;
        trashMode = r.trashDir !== undefined;
        return;
      }

      if (!targetDir || schemaVersion === undefined) {
        fail("Missing journal intent");
        return;
      }
      if (!matchingSession(r)) {
        fail("Journal record session mismatch");
        return;
      }

      if (r.type === "candidate") {
        if (
          armed ||
          !boundedString(r.candidateId, MAX_ID) ||
          !absolutePath(r.path) ||
          candidates.has(r.candidateId) ||
          candidates.size >= 100_000
        ) {
          fail("Invalid journal candidate");
          return;
        }
        candidates.set(r.candidateId, {
          candidateId: r.candidateId,
          path: r.path,
          status: "unknown",
        });
      } else if (r.type === "armed") {
        if (armed || !exactCount(r.selectedCount) || r.selectedCount !== candidates.size)
          fail("Invalid journal admission");
        else armed = true;
      } else if (r.type === "outcome") {
        const validStatuses =
          schemaVersion === 1
            ? ["deleted", "failed", "covered", "unattempted"]
            : ["removed", "failed", "unattempted", "trash", "covered", "unknown"];
        if (
          !armed ||
          !boundedString(r.candidateId, MAX_ID) ||
          !candidates.has(r.candidateId) ||
          outcomes.has(r.candidateId) ||
          typeof r.status !== "string" ||
          !validStatuses.includes(r.status) ||
          (r.coveredBy !== undefined &&
            (!boundedString(r.coveredBy, MAX_ID) || !candidates.has(r.coveredBy)))
        ) {
          fail("Invalid journal outcome");
          return;
        }
        outcomes.set(r.candidateId, {
          status: r.status as RecoveredApplyOutcomeStatus,
          ...(typeof r.coveredBy === "string" ? { coveredBy: r.coveredBy } : {}),
        });
      } else if (r.type === "trash_move") {
        if (
          !armed ||
          !absolutePath(r.path) ||
          !absolutePath(r.destination) ||
          (r.durable !== undefined && (schemaVersion !== 2 || r.durable !== false)) ||
          trashMoves.length >= candidates.size
        ) {
          fail("Invalid trash receipt");
          return;
        }
        trashMoves.push({
          path: r.path,
          destination: r.destination,
          ...(r.durable === false ? { durable: false as const } : {}),
        });
      } else if (schemaVersion === 1 && r.type === "complete") {
        if (
          !armed ||
          !exactCount(r.selectedCount) ||
          r.selectedCount !== candidates.size ||
          outcomes.size !== candidates.size ||
          (r.interrupted !== undefined && typeof r.interrupted !== "boolean")
        ) {
          fail("Incomplete journal outcomes");
          return;
        }
        receiptSeen = true;
        stopped = r.interrupted === true;
      } else if (schemaVersion === 2 && r.type === "receipt") {
        if (
          !armed ||
          r.schema !== 2 ||
          !validSessionId(r.receiptId) ||
          !exactCount(r.selectedCount) ||
          !exactCount(r.outcomeCount) ||
          r.selectedCount !== candidates.size ||
          r.outcomeCount !== outcomes.size ||
          typeof r.stopped !== "boolean" ||
          !receiptConsistent()
        ) {
          fail("Incomplete or invalid terminal journal receipt");
          return;
        }
        receiptSeen = true;
        receiptId = r.receiptId;
        stopped = r.stopped;
      } else if (schemaVersion === 2 && r.type === "commit") {
        if (!receiptSeen || r.receiptId !== receiptId) {
          fail("Commit record without its receipt");
          return;
        }
        commitSeen = true;
      } else {
        fail("Unknown apply journal record");
      }
    };

    const buffer = Buffer.alloc(8192);
    let carry = Buffer.alloc(0);
    while (true) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      count += n;
      if (count > maxBytes) throw new GuardrailError("Apply journal grew beyond its limit");
      const data = Buffer.concat([carry, buffer.subarray(0, n)]);
      let start = 0;
      for (let i = 0; i < data.length; i++)
        if (data[i] === 10) {
          if (i - start > MAX_LINE) throw new GuardrailError("Oversized journal record");
          const text = data.subarray(start, i).toString("utf8");
          if (text) consume(text);
          start = i + 1;
        }
      carry = Buffer.from(data.subarray(start));
      if (carry.length > MAX_LINE) throw new GuardrailError("Oversized journal record");
    }
    if (carry.length && !parseError) fail("Trailing torn apply journal record", "torn");
    if (!targetDir && !parseError) fail("Missing journal intent");
    if (trustIssue && !parseError)
      fail(`Untrusted apply journal: ${trustIssue.subject} ${trustReason(trustIssue.issue)}`);

    const lock = options.lock ?? readApplyLockStatus();
    // Keyed to the journal itself, never only to a path spelling: an alias
    // (symlinked config dir, hard link, bind mount) names the same inode.
    const activeSession =
      lock.owner &&
      ((sessionId !== undefined && lock.owner.sessionId === sessionId) ||
        (lock.owner.journalIdentity?.device === String(meta.dev) &&
          lock.owner.journalIdentity.inode === String(meta.ino)) ||
        resolve(lock.owner.journalPath) === resolve(path))
        ? { pid: lock.owner.pid, processStatus: lock.processStatus ?? ("unknown" as const) }
        : undefined;
    const lockOwnerUnknown = lock.held && lock.owner === undefined;
    const committed = !parseError && (schemaVersion === 1 ? receiptSeen : commitSeen);
    // The owner releases the lock only after its commit is durable. While the
    // lock names this journal, or names an owner nobody can read (it may be
    // this journal), the commit itself is not established.
    const complete = committed && activeSession === undefined && !lockOwnerUnknown;
    if (!parseError) health = complete ? "healthy" : "incomplete";

    for (const candidate of candidates.values()) {
      const outcome = outcomes.get(candidate.candidateId);
      if (complete) {
        candidate.status = outcome!.status;
        if (outcome!.coveredBy !== undefined) candidate.coveredBy = outcome!.coveredBy;
        continue;
      }
      if (outcome) candidate.recordedStatus = outcome.status;
      // Without an intact, trusted prefix admission cannot be ruled out, so
      // nothing is called unattempted.
      candidate.status = armed || parseError ? "unknown" : "unattempted";
    }
    return {
      ...(activeSession ? { activeSession } : {}),
      ...(lockOwnerUnknown ? { lockOwnerUnknown } : {}),
      journalPath: path,
      targetDir,
      complete,
      armed,
      receipt:
        commitSeen || (schemaVersion === 1 && receiptSeen)
          ? "committed"
          : receiptSeen
            ? "provisional"
            : "none",
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      health,
      ...(parseError ? { parseError } : {}),
      ...(trustIssue ? { trustIssue: trustIssue.issue } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(receiptId ? { receiptId } : {}),
      ...(stopped !== undefined ? { stopped } : {}),
      candidates: [...candidates.values()],
      trashMoves: complete ? trashMoves : [],
      uncertain: complete
        ? [...outcomes.values()].filter((outcome) => outcome.status === "unknown").length
        : 0,
      ...(!complete && trashMoves.length > 0 ? { recordedTrashMoves: trashMoves } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/** Evidence anyone else can write is not evidence. Checked on the pinned
 * handle and on the containing directory (whose writers could swap it). */
export type JournalTrustIssue = PosixTrustIssue | "unsafe_directory";

function journalTrustIssue(
  path: string,
  meta: BigIntStats,
): { subject: "file" | "directory"; issue: JournalTrustIssue } | undefined {
  const fileIssue = checkPosixTrust({
    uid: Number(meta.uid),
    gid: Number(meta.gid),
    mode: Number(meta.mode),
  });
  if (fileIssue) return { subject: "file", issue: fileIssue };
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink())
    return { subject: "directory", issue: "unsafe_directory" };
  const dirIssue = checkPosixTrust(parent);
  return dirIssue ? { subject: "directory", issue: dirIssue } : undefined;
}
