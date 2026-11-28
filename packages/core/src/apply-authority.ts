import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { hostname } from "node:os";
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
  /** Linux pid namespace inode identity, when available. */
  pidNamespace?: string;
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
  /** True when mount evidence exceeded the bounded owner record. Overlap then fails closed. */
  mountSourcesTruncated?: boolean;
  createdAt: string;
}

export interface ApplyAuthorityLock {
  path: string;
  kind: "registry" | "apply" | "invalid";
  owner?: ApplyOwnerIdentity;
  ownerProblem?: "missing" | "invalid";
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

const WINDOWS_SYSTEM_ROOT = "C:\\Windows";
const WINDOWS_POWERSHELL = `${WINDOWS_SYSTEM_ROOT}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const WINDOWS_SYSTEM32 = `${WINDOWS_SYSTEM_ROOT}\\System32`;
const WINDOWS_WHOAMI = `${WINDOWS_SYSTEM32}\\whoami.exe`;

/** System executable invocation for platforms where Node cannot use bun:ffi.
 * Never resolve through PATH or the caller's cwd, never inherit a target-tree
 * working directory, and use a minimal system-only environment. Nonstandard
 * Windows system roots fail closed rather than trusting user-controlled env. */
function execSystemFile(file: string, args: string[], timeout: number): string {
  const windows = process.platform === "win32";
  return execFileSync(file, args, {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    cwd: windows ? WINDOWS_SYSTEM32 : "/",
    env: windows
      ? {
          SystemDrive: "C:",
          SystemRoot: WINDOWS_SYSTEM_ROOT,
          ComSpec: `${WINDOWS_SYSTEM32}\\cmd.exe`,
          TEMP: `${WINDOWS_SYSTEM_ROOT}\\Temp`,
          TMP: `${WINDOWS_SYSTEM_ROOT}\\Temp`,
          PATH: `${WINDOWS_SYSTEM32};${WINDOWS_SYSTEM_ROOT};${WINDOWS_SYSTEM32}\\Wbem;${WINDOWS_SYSTEM32}\\WindowsPowerShell\\v1.0`,
        }
      : { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
}

function hostId(): string {
  if (process.env.SWEEP_FAULT_INJECTION === "1" && process.env.SWEEP_APPLY_HOST_ID)
    return process.env.SWEEP_APPLY_HOST_ID;
  if (detectedHostId) return detectedHostId;
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const value = readFileSync(path, "utf8").trim();
      if (/^[0-9a-f]{32}$/i.test(value)) return (detectedHostId = `machine:${value}`);
    } catch {}
  }
  if (process.platform === "darwin") {
    try {
      const out = execSystemFile("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], 1000);
      const match = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) return (detectedHostId = `machine:${match[1]}`);
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      const out = execSystemFile(
        `${WINDOWS_SYSTEM32}\\reg.exe`,
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        1000,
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
  if (process.env.SWEEP_FAULT_INJECTION === "1" && process.env.SWEEP_APPLY_BOOT_ID)
    return process.env.SWEEP_APPLY_BOOT_ID;
  if (detectedBootId) return detectedBootId;
  try {
    const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (/^[0-9a-f-]{36}$/i.test(value)) return (detectedBootId = value);
  } catch {}
  if (process.platform === "darwin") {
    try {
      const value = execSystemFile("/usr/sbin/sysctl", ["-n", "kern.boottime"], 1000).trim();
      if (value) return (detectedBootId = value);
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      const value = execSystemFile(
        WINDOWS_POWERSHELL,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')",
        ],
        2000,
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

type NativeFfi = {
  dlopen(
    path: string,
    symbols: Record<string, { args: string[]; returns: string }>,
  ): { symbols: Record<string, (...args: unknown[]) => unknown> };
};

const requireModule = createRequire(import.meta.url);
let nativeFfi: NativeFfi | false | undefined;
type DarwinProcSymbols = {
  proc_pidinfo: (...args: unknown[]) => unknown;
  proc_pidpath: (...args: unknown[]) => unknown;
};
type WindowsKernelSymbols = {
  OpenProcess: (...args: unknown[]) => unknown;
  GetProcessTimes: (...args: unknown[]) => unknown;
  QueryFullProcessImageNameW: (...args: unknown[]) => unknown;
  CloseHandle: (...args: unknown[]) => unknown;
  GetCurrentProcess: (...args: unknown[]) => unknown;
};
type WindowsTokenSymbols = {
  OpenProcessToken: (...args: unknown[]) => unknown;
};
type WindowsUserEnvSymbols = {
  GetUserProfileDirectoryW: (...args: unknown[]) => unknown;
};
let darwinProcSymbols: DarwinProcSymbols | undefined;
let windowsKernelSymbols: WindowsKernelSymbols | undefined;
let windowsTokenSymbols: WindowsTokenSymbols | undefined;
let windowsUserEnvSymbols: WindowsUserEnvSymbols | undefined;

/** Load bun:ffi lazily and only when process evidence is needed. The published
 * CLI remains Node-compatible; Node cannot use FFI and falls back to hardened
 * system executables below rather than resolving anything through PATH. */
function loadNativeFfi(): NativeFfi | undefined {
  if (nativeFfi !== undefined) return nativeFfi || undefined;
  try {
    nativeFfi = requireModule("bun:ffi") as NativeFfi;
  } catch {
    nativeFfi = false;
  }
  return nativeFfi || undefined;
}

function darwinProcessEvidenceFfi(pid: number): { start: string; image: string } | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const ffi = loadNativeFfi();
    if (!ffi) return undefined;
    if (!darwinProcSymbols) {
      // Use string ABI descriptors: Bun's numeric FFIType.buffer enum is not
      // accepted by dlopen in current Bun releases, while "buffer" is.
      darwinProcSymbols = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
        proc_pidinfo: { args: ["i32", "i32", "u64", "buffer", "i32"], returns: "i32" },
        proc_pidpath: { args: ["i32", "buffer", "u32"], returns: "i32" },
      }).symbols as unknown as DarwinProcSymbols;
    }
    const info = new Uint8Array(136);
    const infoResult = darwinProcSymbols!.proc_pidinfo(pid, 3, 0, info, info.byteLength) as number;
    if (infoResult !== info.byteLength) return undefined;
    const pathBuffer = new Uint8Array(4096);
    const pathLength = darwinProcSymbols!.proc_pidpath(
      pid,
      pathBuffer,
      pathBuffer.byteLength,
    ) as number;
    if (!Number.isInteger(pathLength) || pathLength <= 0) return undefined;
    const view = new DataView(info.buffer);
    const seconds = view.getBigUint64(120, true);
    const micros = view.getBigUint64(128, true);
    const rawImage = Buffer.from(pathBuffer.buffer, 0, pathLength).toString("utf8");
    const nul = rawImage.indexOf("\0");
    const image = nul === -1 ? rawImage : rawImage.slice(0, nul);
    if (!image) return undefined;
    return { start: `${seconds}.${String(micros).padStart(6, "0")}`, image };
  } catch {
    return undefined;
  }
}

function windowsProcessEvidenceFfi(pid: number): { start: string; image: string } | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const ffi = loadNativeFfi();
    if (!ffi) return undefined;
    if (!windowsKernelSymbols) {
      windowsKernelSymbols = ffi.dlopen("kernel32.dll", {
        OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
        GetProcessTimes: { args: ["u64", "buffer", "buffer", "buffer", "buffer"], returns: "i32" },
        QueryFullProcessImageNameW: { args: ["u64", "u32", "buffer", "buffer"], returns: "i32" },
        CloseHandle: { args: ["u64"], returns: "i32" },
        GetCurrentProcess: { args: [], returns: "u64" },
      }).symbols as unknown as WindowsKernelSymbols;
    }
    const kernel = windowsKernelSymbols!;
    let handle = kernel.OpenProcess(0x1000, 0, pid) as number;
    if (!handle) handle = kernel.OpenProcess(0x0400, 0, pid) as number;
    if (!handle) return undefined;
    try {
      const creation = new Uint8Array(8);
      const exit = new Uint8Array(8);
      const kernelTime = new Uint8Array(8);
      const userTime = new Uint8Array(8);
      if (!kernel.GetProcessTimes(handle, creation, exit, kernelTime, userTime)) return undefined;
      const capacity = 32768;
      const imageBuffer = new Uint8Array(capacity * 2);
      const length = new Uint32Array([capacity]);
      if (!kernel.QueryFullProcessImageNameW(handle, 0, imageBuffer, length)) return undefined;
      const characters = length[0] ?? 0;
      if (characters === 0 || characters > capacity) return undefined;
      const image = Buffer.from(imageBuffer.buffer, 0, characters * 2).toString("utf16le");
      const time = new DataView(creation.buffer);
      const filetime = (BigInt(time.getUint32(4, true)) << 32n) | BigInt(time.getUint32(0, true));
      if (!image || filetime === 0n) return undefined;
      return { start: `filetime:${filetime}`, image };
    } finally {
      kernel.CloseHandle(handle);
    }
  } catch {
    return undefined;
  }
}

const WINDOWS_PROCESS_EVIDENCE_SCRIPT = `
$type = @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
public static class SweepProcessEvidence {
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern IntPtr OpenProcess(uint processAccess, bool inheritHandle, int processId);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool GetProcessTimes(
    IntPtr hProcess,
    out System.Runtime.InteropServices.ComTypes.FILETIME creationTime,
    out System.Runtime.InteropServices.ComTypes.FILETIME exitTime,
    out System.Runtime.InteropServices.ComTypes.FILETIME kernelTime,
    out System.Runtime.InteropServices.ComTypes.FILETIME userTime);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool QueryFullProcessImageName(
    IntPtr hProcess,
    uint flags,
    StringBuilder exeName,
    ref uint size);
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool CloseHandle(IntPtr handle);

  private static long FileTimeValue(System.Runtime.InteropServices.ComTypes.FILETIME value) {
    return ((long)value.dwHighDateTime << 32) | (value.dwLowDateTime & 0xffffffffL);
  }

  private static string Encode(string value) {
    return Convert.ToBase64String(Encoding.Unicode.GetBytes(value));
  }

  public static string InspectEncoded(int pid) {
    IntPtr handle = OpenProcess(0x1000, false, pid);
    if (handle == IntPtr.Zero) handle = OpenProcess(0x0400, false, pid);
    if (handle == IntPtr.Zero) return null;
    try {
      System.Runtime.InteropServices.ComTypes.FILETIME creation;
      System.Runtime.InteropServices.ComTypes.FILETIME exit;
      System.Runtime.InteropServices.ComTypes.FILETIME kernel;
      System.Runtime.InteropServices.ComTypes.FILETIME user;
      if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) return null;
      string start;
      try {
        start = DateTime.FromFileTimeUtc(FileTimeValue(creation)).ToString(
          "o",
          CultureInfo.InvariantCulture);
      } catch {
        return null;
      }
      uint capacity = 32768;
      StringBuilder builder = new StringBuilder((int)capacity);
      uint size = capacity;
      if (!QueryFullProcessImageName(handle, 0, builder, ref size)) return null;
      string image = builder.ToString();
      if (image.Length == 0) return null;
      return Encode(start) + ":" + Encode(image);
    } finally {
      CloseHandle(handle);
    }
  }
}
'@
Add-Type -TypeDefinition $type -ErrorAction Stop
$encoded = [SweepProcessEvidence]::InspectEncoded(__SWEEP_PID__)
if ($null -ne $encoded) {
  Write-Output $encoded
}
`;

let currentWindowsEvidence: { start: string; image: string } | undefined;

function windowsProcessEvidence(pid: number): { start: string; image: string } | undefined {
  if (process.platform !== "win32") return undefined;
  if (pid === process.pid && currentWindowsEvidence) return currentWindowsEvidence;
  const native = windowsProcessEvidenceFfi(pid);
  if (native) {
    if (pid === process.pid) currentWindowsEvidence = native;
    return native;
  }
  // Node has no stable FFI. The compatibility fallback is only the fixed
  // system PowerShell path with a clean system environment outside the target.
  const command = WINDOWS_PROCESS_EVIDENCE_SCRIPT.replace("__SWEEP_PID__", String(pid));
  try {
    const encoded = execSystemFile(
      WINDOWS_POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-Command", command],
      5_000,
    ).trim();
    const [start64, image64] = encoded.split(":");
    if (!start64 || !image64) return undefined;
    const start = Buffer.from(start64, "base64").toString("utf16le");
    const image = Buffer.from(image64, "base64").toString("utf16le");
    if (!start || !image) return undefined;
    const evidence = { start, image };
    if (pid === process.pid) currentWindowsEvidence = evidence;
    return evidence;
  } catch {
    return undefined;
  }
}

function canonicalExecutable(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function processStartTime(pid: number): string | undefined {
  try {
    if (process.platform === "darwin") return darwinProcessEvidence(pid)?.start;
    if (process.platform === "win32") return windowsProcessEvidence(pid)?.start;
  } catch {
    return undefined;
  }
  return undefined;
}

let detectedAccountHome: string | undefined;
let detectedWindowsAccountName: string | undefined;

function homeFromPasswdText(text: string, uid: number): string | undefined {
  for (const line of text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(":");
    if (fields.length >= 6 && Number(fields[2]) === uid && fields[5] && isAbsolute(fields[5]!))
      return fields[5];
  }
  return undefined;
}

const DARWIN_PROC_INFO_SCRIPT = String.raw`
import ctypes
import json
import sys

pid = int(sys.argv[1])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")

class ProcBsdinfo(ctypes.Structure):
    _fields_ = [
        ("pbi_flags", ctypes.c_uint32),
        ("pbi_status", ctypes.c_uint32),
        ("pbi_xstatus", ctypes.c_uint32),
        ("pbi_pid", ctypes.c_uint32),
        ("pbi_ppid", ctypes.c_uint32),
        ("pbi_uid", ctypes.c_uint32),
        ("pbi_gid", ctypes.c_uint32),
        ("pbi_ruid", ctypes.c_uint32),
        ("pbi_rgid", ctypes.c_uint32),
        ("pbi_svuid", ctypes.c_uint32),
        ("pbi_svgid", ctypes.c_uint32),
        ("rfu_1", ctypes.c_uint32),
        ("pbi_comm", ctypes.c_char * 16),
        ("pbi_name", ctypes.c_char * 32),
        ("pbi_nfiles", ctypes.c_uint32),
        ("pbi_pgid", ctypes.c_uint32),
        ("pbi_pjobc", ctypes.c_uint32),
        ("e_tdev", ctypes.c_uint32),
        ("e_tpgid", ctypes.c_uint32),
        ("pbi_nice", ctypes.c_int32),
        ("pbi_start_tvsec", ctypes.c_uint64),
        ("pbi_start_tvusec", ctypes.c_uint64),
    ]

info = ProcBsdinfo()
size = ctypes.sizeof(info)
if lib.proc_pidinfo(pid, 3, 0, ctypes.byref(info), size) != size:
    sys.exit(1)
path = ctypes.create_string_buffer(4096)
if lib.proc_pidpath(pid, path, len(path)) <= 0:
    sys.exit(1)
print(json.dumps({
    "start": f"{info.pbi_start_tvsec}.{info.pbi_start_tvusec:06d}",
    "image": path.value.decode("utf-8", "surrogateescape"),
}))
`;

function darwinProcessEvidence(pid: number): { start?: string; image?: string } | undefined {
  if (process.platform !== "darwin") return undefined;
  const native = darwinProcessEvidenceFfi(pid);
  if (native) return native;
  // Node has no stable FFI. Use only the fixed system Python path with a clean
  // environment outside the target as a conservative compatibility fallback.
  try {
    const out = execSystemFile(
      "/usr/bin/python3",
      ["-c", DARWIN_PROC_INFO_SCRIPT, String(pid)],
      1500,
    ).trim();
    const parsed = JSON.parse(out) as { start?: unknown; image?: unknown };
    return {
      ...(typeof parsed.start === "string" ? { start: parsed.start } : {}),
      ...(typeof parsed.image === "string" ? { image: parsed.image } : {}),
    };
  } catch {
    return undefined;
  }
}

function windowsAccountHomeFfi(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const ffi = loadNativeFfi();
    if (!ffi) return undefined;
    if (!windowsKernelSymbols) {
      windowsKernelSymbols = ffi.dlopen("kernel32.dll", {
        OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
        GetProcessTimes: { args: ["u64", "buffer", "buffer", "buffer", "buffer"], returns: "i32" },
        QueryFullProcessImageNameW: { args: ["u64", "u32", "buffer", "buffer"], returns: "i32" },
        CloseHandle: { args: ["u64"], returns: "i32" },
        GetCurrentProcess: { args: [], returns: "u64" },
      }).symbols as unknown as WindowsKernelSymbols;
    }
    if (!windowsTokenSymbols) {
      windowsTokenSymbols = ffi.dlopen("advapi32.dll", {
        OpenProcessToken: { args: ["u64", "u32", "buffer"], returns: "i32" },
      }).symbols as unknown as WindowsTokenSymbols;
    }
    if (!windowsUserEnvSymbols) {
      windowsUserEnvSymbols = ffi.dlopen("userenv.dll", {
        GetUserProfileDirectoryW: { args: ["u64", "buffer", "buffer"], returns: "i32" },
      }).symbols as unknown as WindowsUserEnvSymbols;
    }
    const token = new BigUint64Array(1);
    if (
      !windowsTokenSymbols.OpenProcessToken(windowsKernelSymbols.GetCurrentProcess(), 0x0008, token)
    )
      return undefined;
    const tokenHandle = token[0]!;
    try {
      const capacity = 32768;
      const path = new Uint8Array(capacity * 2);
      const length = new Uint32Array([capacity]);
      if (!windowsUserEnvSymbols.GetUserProfileDirectoryW(tokenHandle, path, length))
        return undefined;
      let characters = length[0] ?? 0;
      if (characters === 0 || characters > capacity) return undefined;
      // GetUserProfileDirectoryW includes the terminating NUL in lpcchSize.
      if (path[(characters - 1) * 2] === 0 && path[(characters - 1) * 2 + 1] === 0) characters -= 1;
      const value = Buffer.from(path.buffer, 0, characters * 2).toString("utf16le");
      return value && isAbsolute(value) ? value : undefined;
    } finally {
      windowsKernelSymbols.CloseHandle(tokenHandle);
    }
  } catch {
    return undefined;
  }
}

const WINDOWS_PROFILE_SCRIPT = `
$type = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SweepUserProfile {
  [DllImport("advapi32.dll", SetLastError=true)]
  private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("userenv.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  private static extern bool GetUserProfileDirectoryW(IntPtr hToken, StringBuilder pszProfileDir, ref int lpcchSize);
  [DllImport("kernel32.dll")]
  private static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)]
  private static extern bool CloseHandle(IntPtr hObject);
  public static string Current() {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out token)) return null;
    try {
      int capacity = 32768;
      StringBuilder builder = new StringBuilder(capacity);
      int size = capacity;
      if (!GetUserProfileDirectoryW(token, builder, ref size)) return null;
      return builder.ToString();
    } finally {
      CloseHandle(token);
    }
  }
}
'@
Add-Type -TypeDefinition $type -ErrorAction Stop
$profile = [SweepUserProfile]::Current()
if ($null -ne $profile) {
  [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($profile))
}
`;

/** Home directory from the operating-system account database, never HOME.
 * Bun's os.userInfo() currently follows HOME/USER for compatibility, so it is
 * not acceptable authority evidence when the invoking shell environment is
 * attacker-controlled or merely different between desktop and cron. */
function accountHomeDir(): string {
  if (detectedAccountHome) return detectedAccountHome;
  if (process.platform === "win32") {
    const native = windowsAccountHomeFfi();
    if (native) return (detectedAccountHome = native);
    try {
      // .NET Framework resolves this special folder through the user profile
      // infrastructure rather than the mutable USERPROFILE shell variable.
      // Unlike the Add-Type fallback it needs no compiler or writable profile temp state.
      const value = execSystemFile(
        WINDOWS_POWERSHELL,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Environment]::GetFolderPath('UserProfile')",
        ],
        2000,
      ).trim();
      if (value && isAbsolute(value) && !value.includes("\u0000"))
        return (detectedAccountHome = value);
    } catch {}
    try {
      const encoded = execSystemFile(
        WINDOWS_POWERSHELL,
        ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROFILE_SCRIPT],
        10_000,
      ).trim();
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        const value = Buffer.from(encoded, "base64").toString("utf16le");
        if (value && isAbsolute(value)) return (detectedAccountHome = value);
      }
    } catch {}
    throw new GuardrailError(
      "Could not resolve the Windows user profile from the account token; apply authority cannot be made private",
    );
  }
  const uid = process.getuid?.();
  if (uid === undefined)
    throw new GuardrailError("Could not resolve the operating-system user id for apply authority");
  if (process.platform === "linux") {
    for (const getent of ["/usr/bin/getent", "/bin/getent"]) {
      try {
        const out = execSystemFile(getent, ["passwd", String(uid)], 1000);
        const home = homeFromPasswdText(out, uid);
        if (home) return (detectedAccountHome = home);
      } catch {}
    }
    try {
      const home = homeFromPasswdText(readFileSync("/etc/passwd", "utf8"), uid);
      if (home) return (detectedAccountHome = home);
    } catch {}
    throw new GuardrailError(
      `Could not resolve uid ${uid} in the operating-system account database; apply authority cannot be made private`,
    );
  }
  if (process.platform === "darwin") {
    try {
      const username = execSystemFile("/usr/bin/id", ["-un"], 1000).trim();
      const out = execSystemFile(
        "/usr/bin/dscl",
        [".", "-read", `/Users/${username}`, "NFSHomeDirectory"],
        1500,
      );
      const match = out.match(/NFSHomeDirectory:\s*(.+)/);
      const home = match?.[1]?.trim();
      if (home && isAbsolute(home)) return (detectedAccountHome = home);
    } catch {}
    throw new GuardrailError(
      `Could not resolve uid ${uid} in the macOS account database; apply authority cannot be made private`,
    );
  }
  throw new GuardrailError(
    `No operating-system account database resolver for ${process.platform}; apply authority cannot be made private`,
  );
}

function windowsAccountName(): string {
  if (detectedWindowsAccountName) return detectedWindowsAccountName;
  try {
    const value = execSystemFile(WINDOWS_WHOAMI, [], 1000).trim();
    if (value && !value.includes("\u0000")) return (detectedWindowsAccountName = value);
  } catch {}
  try {
    const value = execSystemFile(
      WINDOWS_POWERSHELL,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[System.Security.Principal.WindowsIdentity]::GetCurrent().Name",
      ],
      1500,
    ).trim();
    if (value) return (detectedWindowsAccountName = value);
  } catch {}
  throw new GuardrailError(
    "Could not resolve the Windows account name from the process token; apply authority cannot safely compare owners",
  );
}

function currentExecutable(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return resolve(process.execPath);
  }
}

function currentPidNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    // The procfs symlink's own inode is process-specific; the link target
    // carries the namespace inode shared by processes in the same namespace.
    const match = readlinkSync("/proc/self/ns/pid").match(/^pid:\[(\d+)\]$/);
    return match?.[1] && match[1] !== "0" ? `pid:${match[1]}` : undefined;
  } catch {
    return undefined;
  }
}

function currentUid(): string {
  if (process.platform === "win32") return windowsAccountName();
  const uid = process.getuid?.();
  if (uid === undefined)
    throw new GuardrailError("Could not resolve the operating-system user id for apply authority");
  return String(uid);
}

function identity(kind: ApplyOwnerIdentity["kind"], sessionId: string): ApplyOwnerIdentity {
  const uid = currentUid();
  const startTicks = processStartTicks(process.pid);
  const startTime = processStartTime(process.pid);
  const pidNamespace = currentPidNamespace();
  return {
    version: 1,
    sessionId,
    kind,
    hostId: hostId(),
    bootId: bootId(),
    uid,
    pid: process.pid,
    ...(pidNamespace ? { pidNamespace } : {}),
    ...(startTicks !== undefined ? { processStartTicks: startTicks } : {}),
    ...(startTime !== undefined ? { processStartTime: startTime } : {}),
    executable: currentExecutable(),
    createdAt: new Date().toISOString(),
  };
}

export function applyAuthorityDir(): string {
  const override = process.env.SWEEP_APPLY_AUTHORITY_DIR;
  if (override) {
    if (process.env.SWEEP_FAULT_INJECTION !== "1")
      throw new GuardrailError(
        "SWEEP_APPLY_AUTHORITY_DIR is a test-only fault-injection override and is refused without SWEEP_FAULT_INJECTION=1",
      );
    if (!isAbsolute(override))
      throw new GuardrailError("SWEEP_APPLY_AUTHORITY_DIR must be absolute");
    return override;
  }
  const home = accountHomeDir();
  if (process.platform === "win32")
    return join(home, "AppData", "Local", "sweep", "apply-authority");
  if (process.platform === "darwin")
    return join(home, "Library", "Application Support", "sweep", "apply-authority");
  return join(home, ".local", "state", "sweep", "apply-authority");
}

let supplementalAuthorityDirsForTest: string[] | undefined;

/** Replace supplemental scan locations in tests. Production always uses the
 * fixed per-user runtime compatibility location; test authority overrides do
 * not implicitly scan the developer's real runtime directory. */
export function setSupplementalApplyAuthorityDirsForTest(dirs?: string[]): void {
  supplementalAuthorityDirsForTest = dirs?.map((dir) => resolve(dir));
}

function existingPrivateDir(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if ((stat.mode & 0o077) !== 0) return false;
    return stat.uid === process.getuid?.();
  } catch {
    return false;
  }
}

/** Legacy Linux runtime authority directories scanned for overlap evidence.
 * These are never selected as the write location and are never created here;
 * environment variables cannot redirect them. Only a private systemd-style
 * runtime directory is trusted enough to provide compatibility evidence. */
function supplementalAuthorityDirs(): string[] {
  if (supplementalAuthorityDirsForTest) return supplementalAuthorityDirsForTest;
  if (process.env.SWEEP_APPLY_AUTHORITY_DIR) return [];
  if (process.platform !== "linux") return [];
  const uid = process.getuid?.();
  if (uid === undefined) return [];
  const runtime = join("/run/user", String(uid));
  const candidate = join(runtime, "sweep", "apply-authority");
  if (!existingPrivateDir(runtime) || !existingPrivateDir(candidate)) return [];
  return [candidate];
}

function authorityScanDirs(): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const root of [applyAuthorityDir(), ...supplementalAuthorityDirs()]) {
    const key = normalizePathKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new GuardrailError(
      `Unsafe apply authority directory: ${path}; remove or replace this non-directory/symlink entry before applying`,
    );
  if (process.platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) {
      throw new GuardrailError(
        `Unsafe apply authority directory permissions: ${path}; use chmod 700`,
      );
    }
    if (stat.uid !== process.getuid?.()) {
      throw new GuardrailError(
        `Unsafe apply authority directory owner: ${path}; it is owned by another user, so remove it or correct ownership before applying`,
      );
    }
  }
}

let syncDirHookForTest: ((path: string) => void) | undefined;

export function setSyncDirHookForTest(hook?: (path: string) => void): void {
  if (hook !== undefined && process.env.SWEEP_FAULT_INJECTION !== "1")
    throw new GuardrailError("sync-dir hooks require SWEEP_FAULT_INJECTION=1");
  syncDirHookForTest = hook;
}

function syncDir(path: string): void {
  syncDirHookForTest?.(path);
  if (process.platform === "win32") return;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeOwnerAtomic(
  dir: string,
  owner: ApplyOwnerIdentity,
  rollbackInitialPublication = false,
): void {
  const tmp = join(dir, `owner-${randomUUID()}.tmp`);
  const serialized = JSON.stringify(owner);
  writeFileSync(tmp, serialized, { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, join(dir, ownerFile));
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
  try {
    syncDir(dir);
  } catch (error) {
    // Initial publication must not leave evidence for an acquire whose caller
    // receives no lease. Updates intentionally keep the newest child evidence:
    // deleting it would erase the very registration needed for safe cleanup.
    if (rollbackInitialPublication) {
      try {
        if (readFileSync(join(dir, ownerFile), "utf8") === serialized)
          unlinkSync(join(dir, ownerFile));
      } catch {}
    }
    throw error;
  }
}

function writeOwnerStagingFile(root: string, owner: ApplyOwnerIdentity): string {
  const staging = join(root, `.owner-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = openSync(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, JSON.stringify(owner));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    return staging;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      unlinkSync(staging);
    } catch {}
    throw error;
  }
}

function discardOwnerStagingFile(staging: string): void {
  try {
    unlinkSync(staging);
  } catch {}
}

function releaseRegistryFile(
  path: string,
  root: string,
  expected: { dev: bigint; ino: bigint },
): void {
  const current = lstatSync(path, { bigint: true });
  // Never unlink a replacement if cleanup or operator intervention removed the
  // mutex this process originally published.
  if (current.dev !== expected.dev || current.ino !== expected.ino) return;
  unlinkSync(path);
  if (process.platform !== "win32") syncDir(root);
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
    (o.pidNamespace !== undefined &&
      (typeof o.pidNamespace !== "string" || o.pidNamespace.length > 128)) ||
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
        o.mountSources.some((entry) => typeof entry !== "string" || !isAbsolute(entry)))) ||
    (o.mountSourcesTruncated !== undefined && typeof o.mountSourcesTruncated !== "boolean")
  )
    return undefined;
  return o as unknown as ApplyOwnerIdentity;
}

function readLock(path: string, kind: ApplyAuthorityLock["kind"]): ApplyAuthorityLock {
  try {
    const stat = lstatSync(path);
    const fileMutex = kind === "registry" && stat.isFile() && !stat.isSymbolicLink();
    if (!fileMutex && (!stat.isDirectory() || stat.isSymbolicLink()))
      return { path, kind: "invalid", detail: "unsafe lock object" };
    let raw: string;
    try {
      raw = readFileSync(fileMutex ? path : join(path, ownerFile), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fileMutex)
        return { path, kind, ownerProblem: "missing", detail: "owner record missing" };
      return { path, kind: "invalid", ownerProblem: "invalid", detail: "owner record unreadable" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { path, kind: "invalid", ownerProblem: "invalid", detail: "owner record unreadable" };
    }
    const owner = validOwner(parsed);
    if (!owner || owner.kind !== kind)
      return { path, kind: "invalid", ownerProblem: "invalid", detail: "invalid owner record" };
    return { path, kind, owner };
  } catch {
    return { path, kind: "invalid", ownerProblem: "invalid", detail: "owner record unreadable" };
  }
}

function listApplyAuthorityLocksInRoot(root: string): ApplyAuthorityLock[] {
  if (!existsSync(root)) return [];
  const locks: ApplyAuthorityLock[] = [];
  const registry = join(root, "registry.lock");
  if (existsSync(registry)) locks.push(readLock(registry, "registry"));
  const sessions = join(root, "sessions");
  if (!existsSync(sessions)) return locks;
  for (const entry of readdirSync(sessions, { withFileTypes: true })) {
    if (entry.name.endsWith(".lock")) locks.push(readLock(join(sessions, entry.name), "apply"));
  }
  return locks;
}

export function listApplyAuthorityLocks(): ApplyAuthorityLock[] {
  return authorityScanDirs()
    .flatMap((root) => listApplyAuthorityLocksInRoot(root))
    .sort((a, b) => a.path.localeCompare(b.path));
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

interface MountInfoEntry {
  id: string;
  device: string;
  root: string;
  mountPoint: string;
}

function parseMountInfo(table: string): MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];
  for (const line of table.split("\n")) {
    const fields = line.split(" ");
    if (fields.length < 5) continue;
    const mountPoint = decodeMountInfoPath(fields[4]!);
    if (!mountPoint.startsWith("/")) continue;
    entries.push({
      id: fields[0]!,
      device: fields[2]!,
      root: decodeMountInfoPath(fields[3]!),
      mountPoint,
    });
  }
  return entries;
}

function filesystemPath(root: string, suffix: string): string {
  return suffix ? join(root, suffix) : root;
}

/** Map a filesystem-relative mountinfo root back to visible pathnames. The
 * root field is relative to its filesystem, not to `/`: for a filesystem at
 * /data, root /work/project means /data/work/project. A bind mount has a
 * different mount ID from the original filesystem mount, so use every other
 * same-device mount whose root contains the requested filesystem path. All
 * candidates are retained because parallel bind views can be ambiguous. */
function visibleMountPaths(
  entries: MountInfoEntry[],
  entry: MountInfoEntry,
  fsPath: string,
): string[] {
  const visible = new Set<string>();
  for (const base of entries) {
    if (base.id === entry.id || base.device !== entry.device) continue;
    if (fsPath !== base.root && !pathInside(fsPath, base.root)) continue;
    const suffix = relative(base.root, fsPath);
    visible.add(suffix ? join(base.mountPoint, suffix) : base.mountPoint);
  }
  return [...visible];
}

/** Best-effort Linux bind-mount source paths visible at canonical. Mountinfo
 * roots are filesystem-relative and are resolved through same-device mount
 * points before comparison. Such evidence is conservative: overlap fails
 * closed, while absence is never the only protection because path ancestry
 * and device/inode lineage still apply. */
let mountInfoTableForTest: string | undefined;

export function setMountInfoTableForTest(table?: string): void {
  mountInfoTableForTest = table;
}

function mountSourcesFor(canonical: string): { sources: string[]; truncated: boolean } {
  if (process.platform !== "linux") return { sources: [], truncated: false };
  let table: string | undefined = mountInfoTableForTest;
  if (table === undefined) {
    try {
      table = readFileSync("/proc/self/mountinfo", "utf8");
    } catch {
      return { sources: [], truncated: false };
    }
  }
  const entries = parseMountInfo(table);
  const sources = new Set<string>();
  for (const entry of entries) {
    // If the target is inside this mount, map the same filesystem-relative
    // subtree back to every visible source pathname. If this mount is inside
    // the target, deletion traverses the mounted root, so retain its source.
    if (canonical === entry.mountPoint || pathInside(canonical, entry.mountPoint)) {
      const suffix = relative(entry.mountPoint, canonical);
      for (const source of visibleMountPaths(entries, entry, filesystemPath(entry.root, suffix))) {
        if (source !== canonical) sources.add(source);
      }
    } else if (pathInside(entry.mountPoint, canonical)) {
      for (const source of visibleMountPaths(entries, entry, entry.root)) {
        if (source !== canonical) sources.add(source);
      }
    }
  }
  return { sources: [...sources].slice(0, 64), truncated: sources.size > 64 };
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
  // Bounded owner records cannot silently drop decisive mount evidence. If
  // either side overflowed the mount-source bound, treat the pair as overlapping.
  if (a.mountSourcesTruncated || b.mountSourcesTruncated) return true;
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
  // PID absence is meaningful only within the owner's PID namespace. Distrobox,
  // toolbox, and containerized shells can share home, uid, machine-id, and boot-id
  // while numbering processes independently.
  if (process.platform === "linux" && owner.pidNamespace !== currentPidNamespace())
    return "unknown";
  const ownerPid = pidState(owner.pid);
  if (ownerPid === "unknown") return "unknown";
  if (ownerPid === "live") {
    if (
      processIdentityMatches(
        owner.pid,
        owner.processStartTicks,
        owner.processStartTime,
        owner.executable,
      )
    )
      return "running";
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
    if (state === "live") {
      if (
        processIdentityMatches(
          child.pid,
          child.processStartTicks,
          child.processStartTime,
          child.executable,
        )
      )
        return "running";
      uncertainChild = true;
    }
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

function assertSafeSessionSegment(sessionId: string): void {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(sessionId) || sessionId === "." || sessionId === "..")
    throw new GuardrailError("Apply session id is not a single safe path segment");
}

function processIdentityMatches(
  pid: number,
  startTicks: number | undefined,
  startTime: string | undefined,
  executable: string,
): boolean {
  if (process.platform === "linux") {
    if (startTicks === undefined || processStartTicks(pid) !== startTicks) return false;
    try {
      return realpathSync(`/proc/${pid}/exe`) === executable;
    } catch {
      return false;
    }
  }
  if (process.platform === "darwin") {
    const evidence = darwinProcessEvidence(pid);
    return (
      startTime !== undefined &&
      evidence?.start === startTime &&
      evidence.image !== undefined &&
      canonicalExecutable(evidence.image) === executable
    );
  }
  if (process.platform === "win32") {
    const evidence = windowsProcessEvidence(pid);
    return (
      startTime !== undefined &&
      evidence?.start === startTime &&
      canonicalExecutable(evidence.image) === executable
    );
  }
  return false;
}

/** Acquire a canonical-root apply lease. Registration scan+insert is serialized
 * by an atomically published owner-bearing registry file; crashed or malformed
 * locks fail closed. */
export function acquireApplyAuthority(
  planTarget: string,
  sessionId: string,
  journalPath: string,
  engineBackend?: "js" | "rust",
): ApplyAuthorityLease {
  assertSafeSessionSegment(sessionId);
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
  if (String(targetMeta.dev) !== "0" && String(targetMeta.ino) !== "0") {
    owner.targetDevice = String(targetMeta.dev);
    owner.targetInode = String(targetMeta.ino);
  }
  owner.targetLineage = lineageFor(canonical);
  const mountEvidence = mountSourcesFor(canonical);
  owner.mountSources = mountEvidence.sources;
  if (mountEvidence.truncated) owner.mountSourcesTruncated = true;

  const registry = join(root, "registry.lock");
  const registryOwner = identity("registry", sessionId);
  // Publish the registry mutex as a fully-formed regular file with one atomic
  // hard-link creation. Unlike mkdir-then-write, no registrar can resume into
  // an ownerless replacement and no observer can see a partially published mutex.
  const staging = writeOwnerStagingFile(root, registryOwner);
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 200 && !acquired; attempt++) {
      try {
        linkSync(staging, registry);
        acquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        pause(5);
      }
    }
  } finally {
    discardOwnerStagingFile(staging);
  }
  if (!acquired) {
    throw new ApplyRefusedError(
      `Another apply is updating the shared apply authority: ${registry}. If it crashed, run sweep apply-unlock after inspecting the owner. Nothing removed by this request.`,
      "apply_busy",
    );
  }
  const registryIdentity = lstatSync(registry, { bigint: true });
  try {
    syncDir(root);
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
    try {
      writeOwnerAtomic(lockPath, owner, true);
    } catch (error) {
      try {
        rmdirSync(lockPath);
      } catch {}
      throw error;
    }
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
      releaseRegistryFile(registry, root, registryIdentity);
    } catch {
      // A registry mutex left here is intentionally conservative. apply-unlock
      // can remove it only after the owner identity proves it is stale.
    }
  }
}

const incompleteLockGraceMs = 30_000;

let cleanupTombstonePauseForTest: (() => void) | undefined;

export function setCleanupTombstonePauseForTest(hook?: () => void): void {
  if (hook !== undefined && process.env.SWEEP_FAULT_INJECTION !== "1")
    throw new GuardrailError("cleanup interleaving hooks require SWEEP_FAULT_INJECTION=1");
  cleanupTombstonePauseForTest = hook;
}

function removeLockContentsAndDir(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const entryPath = join(path, entry.name);
    if (entry.isFile() || entry.isSymbolicLink()) unlinkSync(entryPath);
    else if (entry.isDirectory() && entry.name === ".cleanup.lock") rmdirSync(entryPath);
    else throw new GuardrailError(`unexpected lock entry ${entry.name}`);
  }
  rmdirSync(path);
}

/** Compare-and-delete a lock through an atomic sibling tombstone rename. The
 * original directory inode is re-verified after the rename; a replacement or
 * changed owner is restored instead of deleted. */
function removeLockByTombstone(lock: ApplyAuthorityLock, requireOwner: boolean): void {
  const before = lstatSync(lock.path, { bigint: true });
  const fileMutex = before.isFile() && !before.isSymbolicLink();
  if ((!fileMutex && !before.isDirectory()) || before.isSymbolicLink())
    throw new GuardrailError("unsafe lock object");
  const tombstone = `${lock.path}.tombstone-${randomUUID()}`;
  renameSync(lock.path, tombstone);
  cleanupTombstonePauseForTest?.();
  let restore = true;
  try {
    const current = lstatSync(tombstone, { bigint: true });
    if (current.dev !== before.dev || current.ino !== before.ino)
      throw new GuardrailError("lock identity changed during cleanup");
    if (!requireOwner && !fileMutex && existsSync(join(tombstone, ownerFile)))
      throw new GuardrailError("owner appeared before incomplete-lock cleanup");
    if (requireOwner) {
      if (!lock.owner) throw new GuardrailError("missing proven owner");
      const parsed: unknown = JSON.parse(
        readFileSync(fileMutex ? tombstone : join(tombstone, ownerFile), "utf8"),
      );
      const currentOwner = validOwner(parsed);
      if (
        !currentOwner ||
        currentOwner.sessionId !== lock.owner.sessionId ||
        currentOwner.createdAt !== lock.owner.createdAt ||
        currentOwner.pid !== lock.owner.pid
      )
        throw new GuardrailError("owner changed during stale-lock cleanup");
      if (proveOwner(currentOwner) !== "not_found")
        throw new GuardrailError("owner absence changed during stale-lock cleanup");
    }
    if (fileMutex) unlinkSync(tombstone);
    else removeLockContentsAndDir(tombstone);
    restore = false;
  } finally {
    if (restore) {
      try {
        if (!existsSync(lock.path)) renameSync(tombstone, lock.path);
      } catch {
        // Leave the tombstone for inspection; a replacement or restoration
        // failure must never be interpreted as permission to delete it.
      }
    }
  }
}

function removeIncompleteLockDir(lock: ApplyAuthorityLock): void {
  const stat = lstatSync(lock.path, { bigint: true });
  if (Date.now() - Number(stat.mtimeMs) < incompleteLockGraceMs)
    throw new GuardrailError("incomplete lock is too recent to remove safely");
  removeLockByTombstone(lock, false);
}

const cleanupMutexName = "cleanup.lock";

/** Serialize user-requested cleanup. Stale-lock snapshots must not be able to
 * move a replacement registry mutex after another cleanup has completed. The
 * cleanup mutex itself is never included in the lock inventory. */
function acquireApplyCleanupMutex(): { path: string; release(): void } | undefined {
  const root = applyAuthorityDir();
  ensurePrivateDir(root);
  const path = join(root, cleanupMutexName);
  for (let attempt = 0; attempt < 2_000; attempt++) {
    try {
      mkdirSync(path, { mode: 0o700 });
      try {
        writeOwnerAtomic(path, identity("registry", `cleanup-${process.pid}`));
      } catch (error) {
        try {
          rmdirSync(path);
        } catch {}
        throw error;
      }
      return {
        path,
        release() {
          try {
            releaseLockDir(path);
          } catch {
            // A cleanup mutex left here blocks later cleanup conservatively;
            // apply-unlock reports it rather than risking concurrent cleanup.
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Never recover a cleanup mutex automatically. A crashed cleanup is rare,
      // and moving or replacing its mutex would recreate the same race this
      // mutex exists to prevent. Report it for explicit manual inspection.
      const existing = readLock(path, "registry");
      if (existing.owner && proveOwner(existing.owner) === "not_found") return undefined;
      if (!existing.owner) {
        try {
          if (Date.now() - Number(lstatSync(path).mtimeMs) >= incompleteLockGraceMs)
            return undefined;
        } catch {
          return undefined;
        }
      }
      pause(5);
    }
  }
  return undefined;
}

/** Explicit user-requested stale cleanup. Never removes a live, reused,
 * cross-host, or otherwise uncertain owner. Returns paths for reporting. */
export function removeProvenStaleApplyLocks(): {
  removed: string[];
  kept: Array<{ path: string; reason: string }>;
} {
  const cleanup = acquireApplyCleanupMutex();
  if (!cleanup) {
    return {
      removed: [],
      kept: [
        {
          path: join(applyAuthorityDir(), cleanupMutexName),
          reason:
            "cleanup mutex is present; inspect it and remove it manually only after proving no apply-unlock is running",
        },
      ],
    };
  }
  const removed: string[] = [];
  const kept: Array<{ path: string; reason: string }> = [];
  try {
    for (const lock of listApplyAuthorityLocks()) {
      if (!lock.owner) {
        if (lock.ownerProblem !== "missing") {
          kept.push({
            path: lock.path,
            reason: "owner record is unreadable or invalid; inspect it manually",
          });
          continue;
        }
        try {
          if (lock.kind === "registry")
            throw new GuardrailError(
              "ownerless registry mutex cannot be removed safely; inspect it manually",
            );
          removeIncompleteLockDir(lock);
          removed.push(lock.path);
        } catch (error) {
          kept.push({
            path: lock.path,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
        continue;
      }
      const proof = proveOwner(lock.owner);
      if (proof === "not_found") {
        try {
          removeLockByTombstone(lock, true);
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
  } finally {
    cleanup.release();
  }
  return { removed, kept };
}
