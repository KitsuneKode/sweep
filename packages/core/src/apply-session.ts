import { randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ApplyOutcome, ApplyReport, ScanPlan } from "@kitsunekode/sweep-protocol";
import { checkPosixTrust, sweepConfigDir } from "./config.js";
import { ApplyRefusedError, GuardrailError } from "./guardrails.js";
import { assertPlanResources } from "./resource-budget.js";
import { resolveSelectedCandidates } from "./planner.js";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE = 64 * 1024;
export const APPLY_JOURNAL_SCHEMA_VERSION = 2;
export const APPLY_JOURNAL_RETENTION = Object.freeze({
  maxFiles: 64,
  maxTotalBytes: 32 * 1024 * 1024,
  completeFilesKept: 16,
  completeMaxAgeMs: 30 * 24 * 60 * 60 * 1000,
});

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
    const reason =
      trustIssue === "world_writable" ? "is world-writable" : "is group-writable by another group";
    throw new GuardrailError(
      `Unsafe apply journal directory: ${path} ${reason}; tighten permissions with \`chmod 700\` (or \`chmod go-w\`)`,
    );
  }
}

function syncDirectory(path: string): void {
  // Windows does not support opening directories through Node's POSIX API.
  if (process.platform === "win32") return;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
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
}

function applyJournalsDir(): string {
  return join(sweepConfigDir(), "journals");
}

/** Read-only inventory of apply journals. Every entry in the private journal
 * directory counts toward retention, including malformed or non-journal
 * entries; otherwise a foreign file could bypass the bound by naming itself
 * differently. */
export function inspectApplyJournals(): ApplyJournalInventory {
  const dir = applyJournalsDir();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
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
      };
    }
    throw error;
  }
  const lock = readApplyLockStatus();
  const referencedPath = lock.owner ? resolve(lock.owner.journalPath) : undefined;
  const entries: ApplyJournalInventoryEntry[] = [];
  for (const name of names.sort()) {
    const path = join(dir, name);
    try {
      const meta = lstatSync(path, { bigint: true });
      const referenced = referencedPath !== undefined && resolve(path) === referencedPath;
      let health: ApplyJournalInventoryEntry["health"] = "invalid";
      let complete = false;
      let armed = false;
      let parseError = "not a regular apply journal file";
      let stale = false;
      if (meta.isFile() && !meta.isSymbolicLink() && name.endsWith(".jsonl")) {
        try {
          const report = recoverApplyJournal(path);
          health = report.health;
          complete = report.complete;
          armed = report.armed;
          parseError = report.parseError ?? "";
          stale = !complete && referenced && report.activeSession?.processStatus === "not_found";
        } catch (error) {
          health = "unreadable";
          parseError = error instanceof Error ? error.message : String(error);
        }
      }
      entries.push({
        path,
        size: Number(meta.size),
        mtimeMs: Number(meta.mtimeMs),
        device: String(meta.dev),
        inode: String(meta.ino),
        health,
        complete,
        armed,
        referenced,
        stale,
        ...(parseError ? { parseError } : {}),
      });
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
        referenced: referencedPath !== undefined && resolve(path) === referencedPath,
        stale: false,
        parseError: error instanceof Error ? error.message : String(error),
      });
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
  };
}

/** Bounded retention for forensic state. Only healthy, complete, unreferenced
 * journals are removable. Incomplete, unknown, torn, invalid, unsupported,
 * unreadable, or lock-referenced journals are never pruned automatically. */
export function pruneApplyJournals(now = Date.now()): {
  removed: string[];
  kept: string[];
  errors: Array<{ path: string; error: string }>;
} {
  const inventory = inspectApplyJournals();
  const healthy = inventory.entries
    .filter((entry) => entry.health === "healthy" && entry.complete && !entry.referenced)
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
  const kept = inventory.entries.map((entry) => entry.path);
  const errors: Array<{ path: string; error: string }> = [];
  for (const entry of removable.values()) {
    try {
      const current = lstatSync(entry.path, { bigint: true });
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        String(current.dev) !== entry.device ||
        String(current.ino) !== entry.inode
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

function enforceApplyJournalBounds(): void {
  pruneApplyJournals();
  const inventory = inspectApplyJournals();
  if (
    inventory.entries.length >= APPLY_JOURNAL_RETENTION.maxFiles ||
    inventory.totalBytes >= APPLY_JOURNAL_RETENTION.maxTotalBytes
  ) {
    throw new ApplyRefusedError(
      `Apply journal inventory is at its bounded retention limit (${inventory.entries.length} files, ${inventory.totalBytes} bytes). Inspect incomplete or unknown journals with sweep recover; sweep never deletes them automatically.`,
      "journal_retention_exceeded",
    );
  }
}

export interface ApplySession {
  journalPath: string;
  finish(report: ApplyReport): void;
  close(): void;
}

/** All CLI applies sharing a config directory serialize, including overlapping
 * scan roots. Stale locks are never guessed safe: a detached native child may
 * outlive its host. External filesystem writers do not participate in this lock. */
export function beginApplySession(plan: ScanPlan, engine: string, trashDir?: string): ApplySession {
  assertPlanResources(plan);
  const selected = resolveSelectedCandidates(plan);
  const root = sweepConfigDir();
  privateDirectory(root);
  const journals = join(root, "journals");
  privateDirectory(journals);
  enforceApplyJournalBounds();
  const lock = join(root, "apply.lock");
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
  const sessionId = randomUUID();
  const journalPath = join(journals, `${Date.now()}-${sessionId}.jsonl`);
  let fd: number | undefined;
  let bytes = 0;
  let finished = false;
  let completionStarted = false;
  let closed = false;
  const append = (record: unknown) => {
    if (fd === undefined) throw new Error("Apply journal is closed");
    const data = Buffer.from(`${JSON.stringify(record)}\n`);
    if (data.length > MAX_LINE || bytes + data.length > MAX_BYTES) {
      throw new GuardrailError("Apply journal size limit exceeded");
    }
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
    }
  };
  try {
    fd = openSync(
      journalPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const owner = openSync(join(lock, "owner.json"), "wx", 0o600);
    try {
      writeAll(
        owner,
        Buffer.from(
          JSON.stringify({ sessionId, pid: process.pid, journalPath, targetDir: plan.targetDir }),
        ),
      );
      fsyncSync(owner);
    } finally {
      closeSync(owner);
    }
    syncDirectory(lock);
    syncDirectory(root);
    const createdAt = new Date().toISOString();
    append({ type: "journal", schema: APPLY_JOURNAL_SCHEMA_VERSION, sessionId, createdAt });
    append({
      type: "intent",
      schema: APPLY_JOURNAL_SCHEMA_VERSION,
      sessionId,
      targetDir: plan.targetDir,
      engine,
      trashDir,
      createdAt,
    });
    for (const candidate of selected) {
      append({
        type: "candidate",
        sessionId,
        candidateId: candidate.id,
        path: candidate.path,
        identity: candidate.identity,
      });
    }
    append({ type: "armed", sessionId, selectedCount: selected.length });
    fsyncSync(fd);
    syncDirectory(journals);
    return {
      journalPath,
      finish(report) {
        if (finished) throw new Error("Apply journal already completed");
        const known = new Set(selected.map((c) => c.id));
        const seen = new Set<string>();
        if (
          !report.outcomes ||
          report.outcomes.length !== known.size ||
          report.targetDir !== plan.targetDir
        ) {
          throw new Error("Apply report does not account for every journal intent");
        }
        for (const outcome of report.outcomes) {
          if (
            !known.has(outcome.candidateId) ||
            seen.has(outcome.candidateId) ||
            !["deleted", "failed", "covered", "unattempted"].includes(outcome.status) ||
            (outcome.coveredBy !== undefined && !known.has(outcome.coveredBy))
          )
            throw new Error("Invalid apply journal outcome");
          seen.add(outcome.candidateId);
        }
        completionStarted = true;
        const selectedById = new Map(selected.map((candidate) => [candidate.id, candidate]));
        const trashPaths = new Set((report.trashMoves ?? []).map((move) => move.path));
        for (const outcome of report.outcomes) {
          const candidate = selectedById.get(outcome.candidateId)!;
          const covering = outcome.coveredBy ? selectedById.get(outcome.coveredBy) : undefined;
          const movedToTrash =
            trashPaths.has(candidate.path) || (covering ? trashPaths.has(covering.path) : false);
          const status =
            outcome.status === "failed"
              ? "failed"
              : outcome.status === "unattempted"
                ? "unattempted"
                : movedToTrash
                  ? "trash"
                  : "removed";
          append({
            type: "outcome",
            sessionId,
            candidateId: outcome.candidateId,
            status,
            ...(outcome.coveredBy ? { coveredBy: outcome.coveredBy } : {}),
          });
        }
        for (const move of report.trashMoves ?? [])
          append({ type: "trash_move", sessionId, ...move });
        // Outcomes must be durable before the single terminal receipt. Without
        // this ordering a crash can preserve the receipt while losing the item
        // accounting that justifies it.
        fsyncSync(fd!);
        append({
          type: "receipt",
          schema: APPLY_JOURNAL_SCHEMA_VERSION,
          sessionId,
          receiptId: randomUUID(),
          selectedCount: seen.size,
          outcomeCount: seen.size,
          stopped: report.interrupted ?? false,
          createdAt: new Date().toISOString(),
        });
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

export interface ApplyLockStatus {
  held: boolean;
  lockPath: string;
  ageMs?: number;
  owner?: { sessionId: string; pid: number; journalPath: string; targetDir: string };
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
    if (ownerMeta.dev !== before.dev || ownerMeta.ino !== before.ino || ownerMeta.size > 4096n)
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
      typeof owner.sessionId !== "string" ||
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
  complete: boolean;
  armed: boolean;
  schemaVersion?: number;
  health: ApplyJournalHealth;
  parseError?: string;
  sessionId?: string;
  receiptId?: string;
  stopped?: boolean;
  activeSession?: { pid: number; processStatus: "running" | "not_found" | "unknown" };
  candidates: Array<{
    candidateId: string;
    path: string;
    status: RecoveredApplyOutcomeStatus;
    /** An uncommitted record, never authority to retry or restore. */
    recordedStatus?: RecoveredApplyOutcomeStatus;
  }>;
  /** Uncommitted move records from an incomplete journal, for inspection only. */
  recordedTrashMoves?: Array<{ path: string; destination: string }>;
  trashMoves: Array<{ path: string; destination: string }>;
}

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 80;
}

/** Read bounded records from one regular pinned handle. Never executes paths,
 * releases locks, restores payloads or retries an operation from a journal.
 * Structural damage is reported as invalid/torn/unsupported instead of being
 * interpreted as success or crashing the read-only recovery command. */
export function recoverApplyJournal(path: string): RecoveredApplyJournal {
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
      meta.size > BigInt(MAX_BYTES)
    )
      throw new GuardrailError("Invalid or oversized apply journal");

    let targetDir = "";
    let armed = false;
    let terminalSeen = false;
    let schemaVersion: number | undefined;
    let sessionId: string | undefined;
    let receiptId: string | undefined;
    let stopped: boolean | undefined;
    let recordCount = 0;
    let health: ApplyJournalHealth = "incomplete";
    let parseError: string | undefined;
    let count = 0;
    const candidates = new Map<string, RecoveredApplyJournal["candidates"][number]>();
    const outcomes = new Map<string, RecoveredApplyOutcomeStatus>();
    const trashMoves: RecoveredApplyJournal["trashMoves"] = [];

    const fail = (reason: string, kind: ApplyJournalHealth = "invalid") => {
      if (parseError) return;
      parseError = reason;
      health = kind;
      terminalSeen = false;
    };
    const matchingSession = (r: Record<string, unknown>) =>
      schemaVersion === 1 || (sessionId !== undefined && r.sessionId === sessionId);

    const consume = (line: string) => {
      if (parseError) return;
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        fail("Invalid JSON in apply journal record");
        return;
      }
      if (!record || typeof record !== "object") {
        fail("Invalid apply journal record");
        return;
      }
      const r = record as Record<string, unknown>;
      recordCount++;
      if (terminalSeen) {
        fail("Records after journal terminal receipt");
        return;
      }

      if (r.type === "journal") {
        if (recordCount !== 1 || schemaVersion !== undefined || !validSessionId(r.sessionId)) {
          fail("Invalid journal schema header");
          return;
        }
        schemaVersion = r.schema as number;
        sessionId = r.sessionId;
        if (schemaVersion !== APPLY_JOURNAL_SCHEMA_VERSION) {
          fail(`Unsupported apply journal schema ${String(r.schema)}`, "unsupported");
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
          typeof r.targetDir !== "string" ||
          !isAbsolute(r.targetDir)
        ) {
          fail("Invalid journal intent");
          return;
        }
        if (schemaVersion === 1) sessionId = r.sessionId;
        targetDir = r.targetDir;
        return;
      }

      if (!targetDir || schemaVersion === undefined || parseError) {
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
          typeof r.candidateId !== "string" ||
          typeof r.path !== "string" ||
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
        if (armed || r.selectedCount !== candidates.size) fail("Invalid journal admission");
        else armed = true;
      } else if (r.type === "outcome") {
        const validStatuses =
          schemaVersion === 1
            ? ["deleted", "failed", "covered", "unattempted"]
            : ["removed", "failed", "unattempted", "trash"];
        if (
          !armed ||
          typeof r.candidateId !== "string" ||
          !candidates.has(r.candidateId) ||
          outcomes.has(r.candidateId) ||
          !validStatuses.includes(String(r.status))
        ) {
          fail("Invalid journal outcome");
          return;
        }
        outcomes.set(r.candidateId, r.status as RecoveredApplyOutcomeStatus);
      } else if (r.type === "trash_move") {
        if (
          !armed ||
          typeof r.path !== "string" ||
          typeof r.destination !== "string" ||
          trashMoves.length >= candidates.size
        ) {
          fail("Invalid trash receipt");
          return;
        }
        trashMoves.push({ path: r.path, destination: r.destination });
      } else if (schemaVersion === 1 && r.type === "complete") {
        if (!armed || r.selectedCount !== candidates.size || outcomes.size !== candidates.size) {
          fail("Incomplete journal outcomes");
          return;
        }
        terminalSeen = true;
        stopped = r.interrupted === true;
      } else if (schemaVersion === 2 && r.type === "receipt") {
        if (
          !armed ||
          r.schema !== 2 ||
          !validSessionId(r.receiptId) ||
          r.selectedCount !== candidates.size ||
          r.outcomeCount !== outcomes.size ||
          outcomes.size !== candidates.size ||
          typeof r.stopped !== "boolean"
        ) {
          fail("Incomplete or invalid terminal journal receipt");
          return;
        }
        terminalSeen = true;
        receiptId = r.receiptId;
        stopped = r.stopped;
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
      if (count > MAX_BYTES) throw new GuardrailError("Apply journal grew beyond its limit");
      const data = Buffer.concat([carry, buffer.subarray(0, n)]);
      let start = 0;
      for (let i = 0; i < data.length; i++)
        if (data[i] === 10) {
          if (i - start > MAX_LINE) throw new GuardrailError("Oversized journal record");
          const line = data.subarray(start, i).toString("utf8");
          if (line) consume(line);
          start = i + 1;
        }
      carry = Buffer.from(data.subarray(start));
      if (carry.length > MAX_LINE) throw new GuardrailError("Oversized journal record");
    }
    if (carry.length && !parseError) {
      health = "torn";
      parseError = "Trailing torn apply journal record";
      terminalSeen = false;
    }
    if (!targetDir && !parseError) {
      health = "invalid";
      parseError = "Missing journal intent";
    }
    const complete = terminalSeen && !parseError;
    if (!parseError) health = complete ? "healthy" : "incomplete";
    else if (complete) terminalSeen = false;

    for (const candidate of candidates.values()) {
      if (!complete && outcomes.has(candidate.candidateId))
        candidate.recordedStatus = outcomes.get(candidate.candidateId)!;
      candidate.status = complete
        ? outcomes.get(candidate.candidateId)!
        : armed
          ? "unknown"
          : "unattempted";
    }
    const lock = readApplyLockStatus();
    const activeSession =
      lock.owner && resolve(lock.owner.journalPath) === resolve(path)
        ? { pid: lock.owner.pid, processStatus: lock.processStatus ?? ("unknown" as const) }
        : undefined;
    return {
      ...(activeSession ? { activeSession } : {}),
      journalPath: path,
      targetDir,
      complete,
      armed,
      ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      health,
      ...(parseError ? { parseError } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(receiptId ? { receiptId } : {}),
      ...(stopped !== undefined ? { stopped } : {}),
      candidates: [...candidates.values()],
      trashMoves: complete ? trashMoves : [],
      ...(!complete && trashMoves.length > 0 ? { recordedTrashMoves: trashMoves } : {}),
    };
  } finally {
    closeSync(fd);
  }
}
