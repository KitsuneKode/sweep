import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ApplyRefusedError, GuardrailError } from "./guardrails.js";

export interface ApplyOwnerIdentity {
  version: 1;
  sessionId: string;
  kind: "registry" | "apply";
  hostId: string;
  bootId: string;
  uid: string;
  pid: number;
  processStartTicks?: number;
  /** Opaque platform start timestamp used for PID-reuse forensics. */
  processStartTime?: string;
  executable: string;
  engineBackend?: "js" | "rust";
  childProcesses?: Array<{
    pid: number;
    processStartTicks?: number;
    processStartTime?: string;
    executable: string;
    recordedAt: string;
  }>;
  journalPath?: string;
  targetDir?: string;
  canonicalTarget?: string;
  targetDevice?: string;
  targetInode?: string;
  /** Device/inode identities for the target and each parent, nearest first.
   * Bind-mounted directory aliases can make path strings differ even when the
   * ancestor chain proves overlap. Empty on platforms without useful inode ids. */
  targetLineage?: Array<{ device: string; inode: string }>;
  /** Best-effort Linux bind-mount source paths for this target. */
  mountSources?: string[];
  createdAt: string;
}

export interface ApplyAuthorityLock {
  path: string;
  kind: "registry" | "apply" | "invalid";
  owner?: ApplyOwnerIdentity;
  detail?: string;
}

export interface ApplyAuthorityLease {
  sessionId: string;
  lockPath: string;
  /** Record a destructive child before it receives input. The update is
   * synchronous and fail-closed: if it cannot be journaled into the lock,
   * the caller must kill the child before trusting it. */
  recordChildProcess(pid: number, executable: string): void;
  release(): void;
}

const ownerFile = "owner.json";

let detectedHostId: string | undefined;
let detectedBootId: string | undefined;

function hostId(): string {
  if (process.env.SWEEP_APPLY_HOST_ID) return process.env.SWEEP_APPLY_HOST_ID;
  if (detectedHostId) return detectedHostId;
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const value = readFileSync(path, "utf8").trim();
      if (/^[0-9a-f]{32}$/i.test(value)) return (detectedHostId = `machine:${value}`);
    } catch {}
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 1000,
      });
      const match = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) return (detectedHostId = `machine:${match[1]}`);
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", timeout: 1000 },
      );
      const match = out.match(/MachineGuid\s+REG_SZ\s+([^\s]+)/i);
      if (match?.[1]) return (detectedHostId = `machine:${match[1]}`);
    } catch {}
  }
  // A hostname is forensic metadata, not proof of machine identity on a
  // shared filesystem; proveOwner deliberately treats it as uncertain.
  return (detectedHostId = `hostname:${hostname() || "unknown"}`);
}

function strongHostId(value: string): boolean {
  return value.startsWith("machine:");
}

function bootId(): string {
  if (process.env.SWEEP_APPLY_BOOT_ID) return process.env.SWEEP_APPLY_BOOT_ID;
  if (detectedBootId) return detectedBootId;
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (/^[0-9a-f-]{36}$/i.test(value)) return (detectedBootId = value);
  } catch {}
  if (process.platform === "darwin") {
    try {
      const value = execFileSync("sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8",
        timeout: 1000,
      }).trim();
      if (value) return (detectedBootId = value);
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      const value = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
        ],
        { encoding: "utf8", timeout: 2000 },
      ).trim();
      if (value) return (detectedBootId = value);
    } catch {}
  }
  return (detectedBootId = "unknown-boot");
}

function processStartTicks(pid: number): number | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const afterComm = stat
      .slice(stat.lastIndexOf(") ") + 2)
      .trim()
      .split(/\s+/);
    // proc_pid_stat field 22 (starttime); after removing fields 1-2 it is index 19.
    const value = Number(afterComm[19]);
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function processStartTime(pid: number): string | undefined {
  try {
    if (process.platform === "darwin") {
      const value = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
        encoding: "utf8",
        timeout: 500,
      }).trim();
      return value || undefined;
    }
    if (process.platform === "win32") {
      const value = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`,
        ],
        { encoding: "utf8", timeout: 1000 },
      ).trim();
      return value || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function processExecutable(pid: number): string | undefined {
  try {
    if (process.platform === "darwin") {
      // lsof uses the Darwin process-information interfaces to report the
      // text image. `ps comm` is only a command name and is not identity proof.
      const output = execFileSync("lsof", ["-Fn", "-p", String(pid), "-a", "-d", "txt"], {
        encoding: "utf8",
        timeout: 1000,
      });
      const path = output
        .split("\n")
        .find((line) => line.startsWith("n/") || /^n[A-Za-z]:/.test(line))
        ?.slice(1);
      if (!path) return undefined;
      try {
        return realpathSync(path);
      } catch {
        return resolve(path);
      }
    }
    if (process.platform === "win32") {
      const value = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).Path`],
        { encoding: "utf8", timeout: 1000 },
      ).trim();
      if (!value) return undefined;
      try {
        return realpathSync(value);
      } catch {
        return resolve(value);
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function currentExecutable(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return resolve(process.execPath);
  }
}

function currentUid(): string {
  try {
    return process.platform === "win32"
      ? userInfo().username
      : String(process.getuid?.() ?? userInfo().username);
  } catch {
    return "unknown-user";
  }
}

function identity(kind: ApplyOwnerIdentity["kind"], sessionId: string): ApplyOwnerIdentity {
  const uid = currentUid();
  const startTicks = processStartTicks(process.pid);
  const startTime = processStartTime(process.pid);
  return {
    version: 1,
    sessionId,
    kind,
    hostId: hostId(),
    bootId: bootId(),
    uid,
    pid: process.pid,
    ...(startTicks !== undefined ? { processStartTicks: startTicks } : {}),
    ...(startTime !== undefined ? { processStartTime: startTime } : {}),
    executable: currentExecutable(),
    createdAt: new Date().toISOString(),
  };
}

export function applyAuthorityDir(): string {
  const override = process.env.SWEEP_APPLY_AUTHORITY_DIR;
  if (override) {
    if (!isAbsolute(override))
      throw new GuardrailError("SWEEP_APPLY_AUTHORITY_DIR must be absolute");
    return override;
  }
  if (process.platform === "win32") {
    // The authority must be stable for one OS user even when HOME or cache
    // environment variables differ between launching shells.
    return join(homedir(), "AppData", "Local", "sweep", "apply-authority");
  }
  const uid = process.getuid?.() ?? userInfo().username;
  return join("/var/tmp", `sweep-apply-authority-${uid}`);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new GuardrailError(`Unsafe apply authority directory: ${path}`);
  if (process.platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) {
      throw new GuardrailError(
        `Unsafe apply authority directory permissions: ${path}; use chmod 700`,
      );
    }
    if (stat.uid !== process.getuid?.()) {
      throw new GuardrailError(`Unsafe apply authority directory owner: ${path}`);
    }
  }
}

function syncDir(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeOwnerAtomic(dir: string, owner: ApplyOwnerIdentity): void {
  const tmp = join(dir, `owner-${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, join(dir, ownerFile));
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
  syncDir(dir);
}

function validOwner(value: unknown): ApplyOwnerIdentity | undefined {
  if (!value || typeof value !== "object") return undefined;
  const o = value as Record<string, unknown>;
  if (
    o.version !== 1 ||
    typeof o.sessionId !== "string" ||
    o.sessionId.length > 80 ||
    (o.kind !== "registry" && o.kind !== "apply") ||
    typeof o.hostId !== "string" ||
    typeof o.bootId !== "string" ||
    typeof o.uid !== "string" ||
    !Number.isSafeInteger(o.pid) ||
    (o.pid as number) <= 0 ||
    typeof o.executable !== "string" ||
    typeof o.createdAt !== "string" ||
    (o.engineBackend !== undefined && o.engineBackend !== "js" && o.engineBackend !== "rust") ||
    (o.childProcesses !== undefined &&
      (!Array.isArray(o.childProcesses) ||
        o.childProcesses.length > 16 ||
        o.childProcesses.some((child) => {
          if (!child || typeof child !== "object") return true;
          const c = child as Record<string, unknown>;
          return (
            !Number.isSafeInteger(c.pid) ||
            (c.pid as number) <= 0 ||
            typeof c.executable !== "string" ||
            typeof c.recordedAt !== "string" ||
            (c.processStartTicks !== undefined && !Number.isSafeInteger(c.processStartTicks)) ||
            (c.processStartTime !== undefined &&
              (typeof c.processStartTime !== "string" || c.processStartTime.length > 128))
          );
        }))) ||
    (o.processStartTicks !== undefined && !Number.isSafeInteger(o.processStartTicks)) ||
    (o.processStartTime !== undefined &&
      (typeof o.processStartTime !== "string" || o.processStartTime.length > 128)) ||
    (o.journalPath !== undefined &&
      (typeof o.journalPath !== "string" || !isAbsolute(o.journalPath))) ||
    (o.targetDir !== undefined && (typeof o.targetDir !== "string" || !isAbsolute(o.targetDir))) ||
    (o.canonicalTarget !== undefined && typeof o.canonicalTarget !== "string") ||
    (o.targetDevice !== undefined && typeof o.targetDevice !== "string") ||
    (o.targetInode !== undefined && typeof o.targetInode !== "string") ||
    (o.targetLineage !== undefined &&
      (!Array.isArray(o.targetLineage) ||
        o.targetLineage.length > 128 ||
        o.targetLineage.some(
          (entry) =>
            !entry ||
            typeof entry !== "object" ||
            typeof (entry as { device?: unknown }).device !== "string" ||
            typeof (entry as { inode?: unknown }).inode !== "string",
        ))) ||
    (o.mountSources !== undefined &&
      (!Array.isArray(o.mountSources) ||
        o.mountSources.length > 64 ||
        o.mountSources.some((entry) => typeof entry !== "string" || !isAbsolute(entry))))
  )
    return undefined;
  return o as unknown as ApplyOwnerIdentity;
}

function readLock(path: string, kind: ApplyAuthorityLock["kind"]): ApplyAuthorityLock {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return { path, kind: "invalid", detail: "unsafe lock directory" };
    const parsed: unknown = JSON.parse(readFileSync(join(path, ownerFile), "utf8"));
    const owner = validOwner(parsed);
    if (!owner || owner.kind !== kind)
      return { path, kind: "invalid", detail: "invalid owner record" };
    return { path, kind, owner };
  } catch {
    return { path, kind: "invalid", detail: "owner record unavailable" };
  }
}

export function listApplyAuthorityLocks(): ApplyAuthorityLock[] {
  const root = applyAuthorityDir();
  if (!existsSync(root)) return [];
  const locks: ApplyAuthorityLock[] = [];
  const registry = join(root, "registry.lock");
  if (existsSync(registry)) locks.push(readLock(registry, "registry"));
  const sessions = join(root, "sessions");
  if (!existsSync(sessions)) return locks;
  for (const entry of readdirSync(sessions, { withFileTypes: true })) {
    if (entry.name.endsWith(".lock")) locks.push(readLock(join(sessions, entry.name), "apply"));
  }
  return locks.sort((a, b) => a.path.localeCompare(b.path));
}

function normalizePathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function pathInside(child: string, parent: string): boolean {
  const c = normalizePathKey(child);
  const p = normalizePathKey(parent);
  return c !== p && c.startsWith(p.endsWith(sep) ? p : p + sep);
}

function lineageFor(canonical: string): Array<{ device: string; inode: string }> {
  const lineage: Array<{ device: string; inode: string }> = [];
  let current = canonical;
  for (let depth = 0; depth < 128; depth++) {
    try {
      const stat = lstatSync(current, { bigint: true });
      const device = String(stat.dev);
      const inode = String(stat.ino);
      // Windows filesystems may not expose stable inode numbers through the
      // CRT. Zero placeholders must not become accidental identity matches.
      if (inode !== "0" && device !== "0") lineage.push({ device, inode });
    } catch {
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return lineage;
}

function identityMatches(
  deviceA: string | undefined,
  inodeA: string | undefined,
  deviceB: string | undefined,
  inodeB: string | undefined,
): boolean {
  return Boolean(
    deviceA &&
    inodeA &&
    deviceB &&
    inodeB &&
    deviceA !== "0" &&
    inodeA !== "0" &&
    deviceA === deviceB &&
    inodeA === inodeB,
  );
}

function decodeMountInfoPath(value: string): string {
  return value
    .replace(/\\040/g, " ")
    .replace(/\\011/g, "\t")
    .replace(/\\012/g, "\n")
    .replace(/\\134/g, "\\");
}

/** Best-effort Linux bind-mount source paths visible at canonical. Mountinfo
 * roots are filesystem-relative; on complex nested filesystems they can be
 * incomplete. Such evidence is conservative: overlap fails closed, while absence
 * is never the only protection because path ancestry and device/inode lineage
 * still apply. */
function mountSourcesFor(canonical: string): string[] {
  if (process.platform !== "linux") return [];
  let table: string;
  try {
    table = readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return [];
  }
  const sources = new Set<string>();
  for (const line of table.split("\n")) {
    const fields = line.split(" ");
    if (fields.length < 5) continue;
    const root = decodeMountInfoPath(fields[3]!);
    const mountPoint = decodeMountInfoPath(fields[4]!);
    if (
      !mountPoint.startsWith("/") ||
      !(canonical === mountPoint || pathInside(canonical, mountPoint))
    )
      continue;
    const suffix = relative(mountPoint, canonical);
    const source = join("/", root, suffix);
    if (source !== canonical) sources.add(source);
  }
  return [...sources].slice(0, 64);
}

function sameOrInside(a: string, b: string): boolean {
  return normalizePathKey(a) === normalizePathKey(b) || pathInside(a, b) || pathInside(b, a);
}

function overlaps(a: ApplyOwnerIdentity, b: ApplyOwnerIdentity): boolean {
  if (!a.canonicalTarget || !b.canonicalTarget) return true;
  // Path ancestry is an overlap regardless of the descendant's device: a
  // recursive delete traverses the mounted path namespace it can see.
  if (
    normalizePathKey(a.canonicalTarget) === normalizePathKey(b.canonicalTarget) ||
    pathInside(a.canonicalTarget, b.canonicalTarget) ||
    pathInside(b.canonicalTarget, a.canonicalTarget)
  )
    return true;
  // Bind mounts and some volume aliases can make the same directory appear at
  // disjoint canonical paths. Compare each target with the other's ancestor
  // chain; directories cannot be hardlinked, so a device+inode match is a
  // mount-alias relationship rather than ordinary hardlink aliasing.
  if (identityMatches(a.targetDevice, a.targetInode, b.targetDevice, b.targetInode)) return true;
  for (const ancestor of a.targetLineage ?? []) {
    if (identityMatches(ancestor.device, ancestor.inode, b.targetDevice, b.targetInode))
      return true;
  }
  for (const ancestor of b.targetLineage ?? []) {
    if (identityMatches(ancestor.device, ancestor.inode, a.targetDevice, a.targetInode))
      return true;
  }
  // A bind mount can expose a subtree of one target at a disjoint canonical
  // path. Compare the best-effort mounted source paths in both directions.
  for (const source of a.mountSources ?? []) {
    if (b.canonicalTarget && sameOrInside(source, b.canonicalTarget)) return true;
  }
  for (const source of b.mountSources ?? []) {
    if (a.canonicalTarget && sameOrInside(source, a.canonicalTarget)) return true;
  }
  return false;
}

function pidState(pid: number): "live" | "not_found" | "unknown" {
  try {
    process.kill(pid, 0);
    return "live";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "not_found" : "unknown";
  }
}

function proveOwner(owner: ApplyOwnerIdentity): "running" | "not_found" | "unknown" {
  // A pid namespace is machine-local. Never interpret a missing or live pid
  // on this host as evidence about a lock written by another host.
  if (owner.hostId !== hostId() || !strongHostId(owner.hostId) || owner.uid !== currentUid())
    return "unknown";
  // A known boot boundary is stronger evidence than a pid probe: no process
  // from the prior boot can survive it. Unknown boot ids never authorize this.
  if (owner.bootId !== "unknown-boot" && bootId() !== "unknown-boot" && owner.bootId !== bootId())
    return "not_found";
  const ownerPid = pidState(owner.pid);
  if (ownerPid === "unknown") return "unknown";
  if (ownerPid === "live") {
    if (process.platform === "linux") {
      if (
        owner.processStartTicks === undefined ||
        processStartTicks(owner.pid) !== owner.processStartTicks
      )
        return "unknown";
      try {
        if (realpathSync(`/proc/${owner.pid}/exe`) !== owner.executable) return "unknown";
      } catch {
        return "unknown";
      }
      return "running";
    }
    if (process.platform === "darwin" || process.platform === "win32") {
      // These platforms have no /proc, but both expose a process creation
      // timestamp and image path through their process-information APIs. The
      // owner and verification use the same opaque timestamp representation;
      // exact equality plus the executable image defeats ordinary PID reuse
      // without ever treating an unprovable process as gone.
      if (
        owner.processStartTime === undefined ||
        processStartTime(owner.pid) !== owner.processStartTime ||
        processExecutable(owner.pid) !== owner.executable
      )
        return "unknown";
      return "running";
    }
    // Without a portable start-time/executable proof, a live pid is only an
    // observation. It is never enough for automatic or guided stale removal.
    return "unknown";
  }

  // The host pid is gone within the same boot. That is sufficient only when
  // deletion was in-process (js) or every destructive native child registered
  // before input is also gone. A rust owner with no child list is ambiguous:
  // it may have died after spawn but before the synchronous registration
  // write, so it remains locked rather than guessing.
  if (owner.kind === "registry" || owner.engineBackend === "js") return "not_found";
  if (owner.engineBackend !== "rust" || !owner.childProcesses || owner.childProcesses.length === 0)
    return "unknown";
  let uncertainChild = false;
  for (const child of owner.childProcesses) {
    const state = pidState(child.pid);
    if (state === "live") return "running";
    if (state === "unknown") uncertainChild = true;
  }
  return uncertainChild ? "unknown" : "not_found";
}

export function inspectApplyOwner(owner: ApplyOwnerIdentity): "running" | "not_found" | "unknown" {
  return proveOwner(owner);
}

function releaseLockDir(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  try {
    unlinkSync(join(path, ownerFile));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  rmdirSync(path);
}

function pause(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/** Acquire a canonical-root apply lease. Registration scan+insert is atomic
 * under an O_EXCL directory mutex; crashed or malformed locks fail closed. */
export function acquireApplyAuthority(
  planTarget: string,
  sessionId: string,
  journalPath: string,
  engineBackend?: "js" | "rust",
): ApplyAuthorityLease {
  const root = applyAuthorityDir();
  ensurePrivateDir(root);
  const sessions = join(root, "sessions");
  ensurePrivateDir(sessions);
  const canonical = realpathSync(planTarget);
  const targetMeta = lstatSync(canonical, { bigint: true });
  const owner = identity("apply", sessionId);
  owner.journalPath = journalPath;
  if (engineBackend) owner.engineBackend = engineBackend;
  owner.targetDir = planTarget;
  owner.canonicalTarget = canonical;
  owner.targetDevice = String(targetMeta.dev);
  owner.targetInode = String(targetMeta.ino);
  owner.targetLineage = lineageFor(canonical);
  owner.mountSources = mountSourcesFor(canonical);

  const registry = join(root, "registry.lock");
  let acquired = false;
  for (let attempt = 0; attempt < 200 && !acquired; attempt++) {
    try {
      mkdirSync(registry, { mode: 0o700 });
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      pause(5);
    }
  }
  if (!acquired) {
    throw new ApplyRefusedError(
      `Another apply is updating the shared apply authority: ${registry}. If it crashed, run sweep apply-unlock after inspecting the owner. Nothing removed by this request.`,
      "apply_busy",
    );
  }
  const registryOwner = identity("registry", sessionId);
  try {
    writeOwnerAtomic(registry, registryOwner);
    const conflicts: ApplyAuthorityLock[] = [];
    for (const lock of listApplyAuthorityLocks()) {
      if (lock.kind === "invalid") {
        conflicts.push(lock);
      } else if (lock.kind === "apply" && lock.owner && overlaps(lock.owner, owner)) {
        conflicts.push(lock);
      }
    }
    if (conflicts.length > 0) {
      const first = conflicts[0]!;
      const detail = first.owner?.canonicalTarget ?? first.path;
      throw new ApplyRefusedError(
        `Another apply or an unresolved crashed session overlaps this canonical target (${detail}). Inspect sweep recover/doctor; if the owner is proven gone, run sweep apply-unlock. Nothing removed by this request.`,
        "apply_busy",
      );
    }
    const lockPath = join(sessions, `${sessionId}.lock`);
    mkdirSync(lockPath, { mode: 0o700 });
    writeOwnerAtomic(lockPath, owner);
    return {
      sessionId,
      lockPath,
      recordChildProcess(pid, executable) {
        if (!Number.isSafeInteger(pid) || pid <= 0)
          throw new GuardrailError("Invalid destructive child pid");
        const startTicks = processStartTicks(pid);
        const startTime = processStartTime(pid);
        owner.childProcesses = [
          ...(owner.childProcesses ?? []),
          {
            pid,
            ...(startTicks !== undefined ? { processStartTicks: startTicks } : {}),
            ...(startTime !== undefined ? { processStartTime: startTime } : {}),
            executable: (() => {
              try {
                return realpathSync(executable);
              } catch {
                return resolve(executable);
              }
            })(),
            recordedAt: new Date().toISOString(),
          },
        ];
        writeOwnerAtomic(lockPath, owner);
      },
      release() {
        try {
          releaseLockDir(lockPath);
        } catch {
          // Leave an uncertain lock for guided inspection rather than risking a wrong release.
        }
      },
    };
  } finally {
    try {
      releaseLockDir(registry);
    } catch {
      // A registry mutex left here is intentionally conservative. apply-unlock
      // can remove it only after the owner identity proves it is stale.
    }
  }
}

function removeProvenLockDir(lock: ApplyAuthorityLock): void {
  if (!lock.owner) throw new GuardrailError("Cannot remove a lock without an owner record");
  // Claim the exact directory before deleting it. A fixed mkdir is atomic and
  // excludes concurrent sweep cleanups. While it exists no cooperative holder
  // can remove and replace the directory; after claiming it, re-read the owner
  // identity so a replacement that won the race before the claim is not deleted.
  const claim = join(lock.path, ".cleanup.lock");
  try {
    mkdirSync(claim, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new GuardrailError("another stale-lock cleanup is in progress");
    throw error;
  }
  let removeClaim = true;
  try {
    const current = validOwner(JSON.parse(readFileSync(join(lock.path, ownerFile), "utf8")));
    if (
      !current ||
      current.sessionId !== lock.owner.sessionId ||
      current.createdAt !== lock.owner.createdAt ||
      current.pid !== lock.owner.pid
    )
      throw new GuardrailError("owner changed during stale-lock cleanup");
    for (const entry of readdirSync(lock.path, { withFileTypes: true })) {
      if (entry.name === ".cleanup.lock") continue;
      if (!entry.isFile()) throw new Error(`unexpected non-file entry ${entry.name}`);
      unlinkSync(join(lock.path, entry.name));
    }
    rmdirSync(claim);
    removeClaim = false;
    rmdirSync(lock.path);
  } finally {
    if (removeClaim) {
      try {
        rmdirSync(claim);
      } catch {}
    }
  }
}

/** Explicit user-requested stale cleanup. Never removes a live, reused,
 * cross-host, or otherwise uncertain owner. Returns paths for reporting. */
export function removeProvenStaleApplyLocks(): {
  removed: string[];
  kept: Array<{ path: string; reason: string }>;
} {
  const removed: string[] = [];
  const kept: Array<{ path: string; reason: string }> = [];
  for (const lock of listApplyAuthorityLocks()) {
    if (!lock.owner) {
      kept.push({ path: lock.path, reason: lock.detail ?? "invalid owner" });
      continue;
    }
    const proof = proveOwner(lock.owner);
    if (proof === "not_found") {
      try {
        removeProvenLockDir(lock);
        removed.push(lock.path);
      } catch (error) {
        kept.push({
          path: lock.path,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    } else {
      kept.push({
        path: lock.path,
        reason: proof === "running" ? "owner is live" : "owner proof is uncertain",
      });
    }
  }
  return { removed, kept };
}
