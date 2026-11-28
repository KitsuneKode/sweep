import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  GuardrailError,
  assertSafeCwd,
  DARWIN_SYSTEM_ROOTS,
  assertSafePattern,
  assertSizeLimit,
  assertTargetDirectory,
  pathUsesProcessRelativeRoot,
  isPathWithinRoot,
  stripWindowsVerbatimPrefix,
  normalizeWindowsGuardrailPath,
  isWindowsProtectedSpelling,
  isWslWindowsProtectedPath,
} from "./guardrails.js";

describe("assertSafeCwd", () => {
  // ── Blocked paths ──────────────────────────────────────────────────────────

  test("blocks filesystem root /", () => {
    expect(() => assertSafeCwd("/")).toThrow(GuardrailError);
  });

  test("blocks /home (the parent of all home dirs)", () => {
    expect(() => assertSafeCwd("/home")).toThrow(GuardrailError);
  });

  test("blocks os.homedir() directly", () => {
    expect(() => assertSafeCwd(homedir())).toThrow(GuardrailError);
  });

  test("blocks /usr", () => {
    expect(() => assertSafeCwd("/usr")).toThrow(GuardrailError);
  });

  test("blocks /etc", () => {
    expect(() => assertSafeCwd("/etc")).toThrow(GuardrailError);
  });

  test("blocks /var", () => {
    expect(() => assertSafeCwd("/var")).toThrow(GuardrailError);
  });

  // ── Shallow paths ──────────────────────────────────────────────────────────

  test("blocks paths only 1 level below root (e.g. /tmp)", () => {
    expect(() => assertSafeCwd("/tmp")).toThrow(GuardrailError);
  });

  // ── Path traversal ─────────────────────────────────────────────────────────

  test("blocks path traversal resolving to root or system directories", () => {
    expect(() => assertSafeCwd("/tmp/../../etc")).toThrow(GuardrailError);
    // Climb past the root from any checkout depth (worktrees nest deeper).
    expect(() => assertSafeCwd(`${"../".repeat(64)}etc`)).toThrow(GuardrailError);
  });

  test("allows relative path to a valid project directory", () => {
    // `.` is only valid when the process cwd itself is deep enough (not
    // `/workspace` in this environment). A nested relative path is.
    expect(() => assertSafeCwd("./packages/core")).not.toThrow();
  });

  test("blocks a target whose symlink resolves to a protected root", () => {
    // Lexically `link-to-root` is deep under tmpdir - only canonicalizing the
    // target catches that it IS `/`. Without this a symlinked scan root can
    // walk straight past the blocked-root list.
    if (process.platform === "win32") return; // symlink perms vary on Windows
    const dir = mkdtempSync(join(tmpdir(), "sweep-cwd-"));
    const link = join(dir, "link-to-root");
    symlinkSync("/", link);
    try {
      expect(() => assertSafeCwd(link)).toThrow(GuardrailError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("still allows a symlinked target resolving to an ordinary project dir", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "sweep-cwd-ok-"));
    const link = join(tmpdir(), `sweep-cwd-ok-link-${process.pid}`);
    symlinkSync(dir, link);
    try {
      // The link resolves inside tmpdir - deep enough, no protected segment.
      expect(() => assertSafeCwd(link)).not.toThrow();
    } finally {
      rmSync(link, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── Safe paths ────────────────────────────────────────────────────────────

  test("allows a normal project path inside home", () => {
    const projectPath = join(homedir(), "projects", "myapp");
    expect(() => assertSafeCwd(projectPath)).not.toThrow();
  });

  test("allows multi-level temporary project directories", () => {
    expect(() => assertSafeCwd(join(tmpdir(), "project"))).not.toThrow();
    expect(() => assertSafeCwd(join(tmpdir(), "user", "project"))).not.toThrow();
  });

  // ── Error codes ───────────────────────────────────────────────────────────

  test("GuardrailError has code 2", () => {
    try {
      assertSafeCwd("/");
    } catch (err) {
      expect(err instanceof GuardrailError).toBe(true);
      expect((err as GuardrailError).code).toBe(2);
    }
  });
});

describe("assertTargetDirectory", () => {
  test("rejects a path that does not exist", () => {
    const missing = join(tmpdir(), `sweep-missing-${process.pid}`);
    expect(() => assertTargetDirectory(missing)).toThrow(GuardrailError);
    expect(() => assertTargetDirectory(missing)).toThrow(/does not exist/);
  });

  test("rejects a regular file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweep-td-"));
    const file = join(dir, "file.txt");
    writeFileSync(file, "x");
    try {
      expect(() => assertTargetDirectory(file)).toThrow(/not a directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("accepts an existing directory", () => {
    expect(() => assertTargetDirectory(tmpdir())).not.toThrow();
  });

  test("follows a symlink to a directory", () => {
    if (process.platform === "win32") return; // symlink perms vary on Windows
    const dir = mkdtempSync(join(tmpdir(), "sweep-td-"));
    const link = join(tmpdir(), `sweep-td-link-${process.pid}`);
    symlinkSync(dir, link);
    try {
      expect(() => assertTargetDirectory(link)).not.toThrow();
    } finally {
      rmSync(link, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("assertSafePattern", () => {
  test("blocks patterns starting with /", () => {
    expect(() => assertSafePattern("/etc")).toThrow(GuardrailError);
  });

  test("blocks patterns containing ..", () => {
    expect(() => assertSafePattern("../secret")).toThrow(GuardrailError);
  });

  test("blocks empty patterns", () => {
    expect(() => assertSafePattern("")).toThrow(GuardrailError);
  });

  test("blocks whitespace-only patterns", () => {
    expect(() => assertSafePattern("   ")).toThrow(GuardrailError);
  });

  test("allows node_modules", () => {
    expect(() => assertSafePattern("node_modules")).not.toThrow();
  });

  test("allows glob pattern *.tsbuildinfo", () => {
    expect(() => assertSafePattern("*.tsbuildinfo")).not.toThrow();
  });

  test("allows .next", () => {
    expect(() => assertSafePattern(".next")).not.toThrow();
  });
});

describe("assertSafeCwd: adversarial inputs", () => {
  test("blocks null-byte injection in path", () => {
    // Null bytes in paths can confuse C-level FS calls
    expect(() => assertSafeCwd(join(tmpdir(), "project\x00evil"))).toThrow(GuardrailError);
  });

  test("blocks paths that resolve to system directories via symlink-style traversal", () => {
    if (process.platform === "win32") {
      expect(() => assertSafeCwd("C:\\Windows\\System32\\..\\..")).toThrow(GuardrailError);
    } else {
      expect(() => assertSafeCwd("/usr/lib/../../etc")).toThrow(GuardrailError);
    }
  });

  test.if(process.platform === "darwin")("blocks two-segment macOS system trees", () => {
    for (const root of DARWIN_SYSTEM_ROOTS) {
      expect(() => assertSafeCwd(root)).toThrow(GuardrailError);
    }
    // Case-insensitive APFS: a case variant names the same directory.
    expect(() => assertSafeCwd("/system/library")).toThrow(GuardrailError);
    // Deeper project paths stay usable; their contents are judged per item.
    expect(() => assertSafeCwd("/Users/Shared/projects/app")).not.toThrow();
  });

  test("blocks paths resolving to blocked roots", () => {
    if (process.platform === "win32") {
      expect(() => assertSafeCwd("C:\\Windows")).toThrow(GuardrailError);
      expect(() => assertSafeCwd("C:\\Program Files")).toThrow(GuardrailError);
    } else {
      expect(() => assertSafeCwd("/usr/local")).toThrow(GuardrailError);
      expect(() => assertSafeCwd("/dev")).toThrow(GuardrailError);
      expect(() => assertSafeCwd("/proc")).toThrow(GuardrailError);
      expect(() => assertSafeCwd("/sys")).toThrow(GuardrailError);
    }
  });

  test.skipIf(process.platform === "win32")(
    "prefix-blocks deep Unix OS subtrees while keeping /var, /usr, /run exact-match and /dev/shm usable",
    () => {
      for (const path of [
        "/etc/systemd",
        "/etc/ssh",
        "/sys/class",
        "/proc/sys",
        "/dev/disk",
        "/dev/shm-other",
        "/boot/grub",
        "/bin/sub",
        "/sbin/sub",
        "/lib/x86_64-linux-gnu",
        "/lib64/sub",
        "/run",
      ]) {
        expect(() => assertSafeCwd(path)).toThrow(GuardrailError);
      }
      // /var, /usr, and /run stay exact-match; /dev/shm and look-alike sibling names stay allowed.
      expect(() => assertSafeCwd("/var/www/site")).not.toThrow();
      expect(() => assertSafeCwd("/var/tmp/sweep-test/project")).not.toThrow();
      expect(() => assertSafeCwd("/usr/local/src/project")).not.toThrow();
      expect(() => assertSafeCwd("/run/media/u/Data/proj")).not.toThrow();
      expect(() => assertSafeCwd("/run/user/1000/gvfs/smb/proj")).not.toThrow();
      expect(() => assertSafeCwd("/dev/shm")).not.toThrow();
      expect(() => assertSafeCwd("/dev/shm/build")).not.toThrow();
      expect(() => assertSafeCwd("/etcetera/project")).not.toThrow();
    },
  );

  test.if(process.platform === "darwin")(
    "prefix-blocks /private/etc subtrees and case variants on macOS",
    () => {
      expect(() => assertSafeCwd("/private/etc/ssh")).toThrow(GuardrailError);
      expect(() => assertSafeCwd("/ETC/ssh")).toThrow(GuardrailError);
      expect(() => assertSafeCwd("/private/var/folders/xy/T/project")).not.toThrow();
    },
  );

  test.if(process.platform === "win32")(
    "prefix-blocks Windows OS subtrees and normalizes verbatim prefixes",
    () => {
      for (const path of [
        "C:\\Windows\\System32",
        "C:\\Windows\\WinSxS",
        "c:\\windows\\temp",
        "D:\\Windows\\System32",
        "\\\\?\\C:\\Windows",
        "\\\\?\\C:\\Windows\\System32",
        "\\\\?\\c:\\windows\\winsxs",
        "\\\\?\\C:\\",
        "\\\\.\\C:\\Windows",
        "\\\\.\\C:\\Windows\\",
        "\\\\.\\C:\\Windows\\System32\\..",
        "//./C:/windows/system32",
        "//./C:/Windows/System32/../..",
        "\\\\.\\D:\\Program Files",
        "\\\\.\\C:\\Users",
      ]) {
        expect(() => assertSafeCwd(path)).toThrow(GuardrailError);
      }
      expect(() => assertSafeCwd("C:\\WindowsBackup\\project")).not.toThrow();
      expect(() => assertSafeCwd("\\\\?\\C:\\Projects\\myapp")).not.toThrow();
      expect(() => assertSafeCwd("\\\\.\\C:\\Projects\\myapp")).not.toThrow();
      expect(() => assertSafeCwd("//./C:/dev/app")).not.toThrow();
      expect(() => assertSafeCwd("\\\\.\\C:\\Users\\me\\proj")).not.toThrow();
    },
  );

  test("allows deeply nested project path", () => {
    const deep = join(homedir(), "work", "clients", "acme", "monorepo", "packages", "api");
    expect(() => assertSafeCwd(deep)).not.toThrow();
  });

  const windowsPrefixCases: ReadonlyArray<{ input: string; windows: boolean; stripped: string }> = [
    { input: "\\\\?\\C:\\Windows\\System32", windows: true, stripped: "C:\\Windows\\System32" },
    { input: "//?/C:/Windows/System32", windows: true, stripped: "C:/Windows/System32" },
    {
      input: "\\\\?\\UNC\\server\\share\\dir",
      windows: true,
      stripped: "\\\\server\\share\\dir",
    },
    {
      input: "\\\\?\\unc\\server\\share\\dir",
      windows: true,
      stripped: "\\\\server\\share\\dir",
    },
    { input: "\\\\?\\C:\\Windows", windows: false, stripped: "\\\\?\\C:\\Windows" },
    { input: "\\\\.\\C:\\Windows\\System32", windows: true, stripped: "C:\\Windows\\System32" },
    { input: "//./C:/Windows/System32", windows: true, stripped: "C:/Windows/System32" },
    {
      input: "\\\\.\\UNC\\server\\share\\dir",
      windows: true,
      stripped: "\\\\server\\share\\dir",
    },
    { input: "//./unc/server/share/dir", windows: true, stripped: "\\\\server/share/dir" },
    { input: "\\\\.\\C:\\Windows", windows: false, stripped: "\\\\.\\C:\\Windows" },
    { input: "C:\\Windows", windows: true, stripped: "C:\\Windows" },
  ];

  test("strips DOS device and verbatim prefixes, and leaves POSIX paths unchanged", () => {
    for (const row of windowsPrefixCases) {
      expect(stripWindowsVerbatimPrefix(row.input, row.windows)).toBe(row.stripped);
    }
  });

  const windowsNormalizedCases: ReadonlyArray<{
    input: string;
    normalized: string;
    protectedRoot: boolean;
  }> = [
    {
      input: "\\\\?\\C:\\Windows\\System32",
      normalized: "C:\\Windows\\System32",
      protectedRoot: true,
    },
    {
      input: "//?/C:/Windows/System32",
      normalized: "C:\\Windows\\System32",
      protectedRoot: true,
    },
    {
      input: "\\\\?\\UNC\\server\\share\\dir",
      normalized: "\\\\server\\share\\dir",
      protectedRoot: false,
    },
    {
      input: "\\\\?\\unc\\Server\\Share\\dir\\..\\",
      normalized: "\\\\Server\\Share",
      protectedRoot: false,
    },
    {
      input: "\\\\.\\C:\\Windows\\System32",
      normalized: "C:\\Windows\\System32",
      protectedRoot: true,
    },
    {
      input: "//./c:/windows/system32",
      normalized: "c:\\windows\\system32",
      protectedRoot: true,
    },
    {
      input: "\\\\.\\c:\\Windows\\System32\\..\\",
      normalized: "c:\\Windows",
      protectedRoot: true,
    },
    {
      input: "//./C:/Windows/System32/../..",
      normalized: "C:\\",
      protectedRoot: true,
    },
    {
      input: "\\\\.\\UNC\\server\\share\\dir",
      normalized: "\\\\server\\share\\dir",
      protectedRoot: false,
    },
    {
      input: "//./unc/Server/Share/Windows/..",
      normalized: "\\\\Server\\Share",
      protectedRoot: false,
    },
    { input: "\\\\?\\C:\\Windows\\", normalized: "C:\\Windows", protectedRoot: true },
    {
      input: "\\\\.\\C:\\WindowsBackup\\project",
      normalized: "C:\\WindowsBackup\\project",
      protectedRoot: false,
    },
    {
      input: "\\\\.\\C:\\Projects\\myapp",
      normalized: "C:\\Projects\\myapp",
      protectedRoot: false,
    },
    { input: "\\\\.\\C:\\Program Files\\", normalized: "C:\\Program Files", protectedRoot: true },
    {
      input: "\\\\.\\C:\\Program Files\\App",
      normalized: "C:\\Program Files\\App",
      protectedRoot: false,
    },
    {
      input: "\\\\.\\C:\\Program Files (x86)",
      normalized: "C:\\Program Files (x86)",
      protectedRoot: true,
    },
    { input: "\\\\.\\D:\\Users", normalized: "D:\\Users", protectedRoot: true },
    {
      input: "\\\\.\\D:\\Users\\me\\proj",
      normalized: "D:\\Users\\me\\proj",
      protectedRoot: false,
    },
    { input: "\\\\.\\C:\\usr\\local", normalized: "C:\\usr\\local", protectedRoot: true },
    {
      input: "\\\\.\\C:\\usr\\local\\src",
      normalized: "C:\\usr\\local\\src",
      protectedRoot: false,
    },
    { input: "\\\\.\\C:\\usr", normalized: "C:\\usr", protectedRoot: true },
    { input: "\\\\.\\C:\\etc", normalized: "C:\\etc", protectedRoot: true },
    { input: "\\\\.\\C:\\etc\\project", normalized: "C:\\etc\\project", protectedRoot: false },
    { input: "C:\\Windows\\..\\Users\\me", normalized: "C:\\Users\\me", protectedRoot: false },
    { input: "C:/windows/system32/../..", normalized: "C:\\", protectedRoot: true },
    { input: "\\\\?\\c:\\windows\\winsxs", normalized: "c:\\windows\\winsxs", protectedRoot: true },
  ];

  test("normalizes device and verbatim spellings before the Windows root check", () => {
    for (const row of windowsNormalizedCases) {
      expect(normalizeWindowsGuardrailPath(row.input)).toBe(row.normalized);
      expect(isWindowsProtectedSpelling(row.input)).toBe(row.protectedRoot);
    }
  });

  const wslProtectedCases: ReadonlyArray<{ path: string; protectedRoot: boolean }> = [
    { path: "/mnt/c/Windows", protectedRoot: true },
    { path: "/mnt/c/Windows/", protectedRoot: true },
    { path: "/mnt/C/windows/System32", protectedRoot: true },
    { path: "/MNT/c/WINDOWS/WinSxS", protectedRoot: true },
    { path: "/mnt/c/Users/../Windows/System32", protectedRoot: true },
    { path: "/mnt/c/Windows/System32/..", protectedRoot: true },
    { path: "/mnt/c/Windows/../Users/me/proj", protectedRoot: false },
    { path: "/mnt/c", protectedRoot: true },
    { path: "/mnt/c/", protectedRoot: true },
    { path: "/mnt/d", protectedRoot: true },
    { path: "/mnt/c/Program Files", protectedRoot: true },
    { path: "/mnt/c/Program Files/", protectedRoot: true },
    { path: "/mnt/c/program files/App", protectedRoot: false },
    { path: "/mnt/c/Program Files (x86)", protectedRoot: true },
    { path: "/mnt/c/Users", protectedRoot: true },
    { path: "/mnt/c/Users/me/proj", protectedRoot: false },
    { path: "/mnt/c/ProgramData", protectedRoot: true },
    { path: "/mnt/c/usr", protectedRoot: true },
    { path: "/mnt/c/usr/local", protectedRoot: true },
    { path: "/mnt/c/usr/local/src", protectedRoot: false },
    { path: "/mnt/c/usr/bin", protectedRoot: false },
    { path: "/mnt/c/etc", protectedRoot: true },
    { path: "/mnt/c/etc/project", protectedRoot: false },
    { path: "/mnt/c/WindowsBackup/project", protectedRoot: false },
    { path: "/mnt/c/Windows.old/project", protectedRoot: false },
    { path: "/mnt/c/dev/app", protectedRoot: false },
    { path: "/mnt/data/Windows", protectedRoot: false },
    { path: "/mnt/wsl/Windows", protectedRoot: false },
    { path: "/mnt/cc/Windows", protectedRoot: false },
    { path: "/media/c/Windows", protectedRoot: false },
    { path: "\\mnt\\c\\Windows\\System32", protectedRoot: true },
    { path: "/mnt/c\\Users\\..\\Windows", protectedRoot: true },
    { path: "/mnt//c///Windows/", protectedRoot: true },
    { path: "/etc/mnt/c/Windows", protectedRoot: false },
    { path: "/mnt/c/../../etc", protectedRoot: false },
  ];

  test("WSL Windows system roots match case-insensitively, with either slash", () => {
    for (const row of wslProtectedCases) {
      expect(isWslWindowsProtectedPath(row.path)).toBe(row.protectedRoot);
    }
  });

  test.skipIf(process.platform !== "linux")(
    "refuses WSL Windows system roots and still scans project mounts",
    () => {
      for (const path of [
        "/mnt/c/Windows",
        "/mnt/c/WINDOWS/System32",
        "/mnt/d/Program Files",
        "/mnt/c",
        "/mnt/c/Users",
        "/mnt/c/Users/../Windows",
        "/MNT/c/windows/",
      ]) {
        expect(() => assertSafeCwd(path)).toThrow(GuardrailError);
      }
      for (const path of [
        "/mnt/c/Users/me/proj",
        "/mnt/c/dev/app",
        "/mnt/c/WindowsBackup/project",
        "/mnt/c/program files/App",
        "/mnt/data/projects/app",
        "/mnt/c/usr/bin",
        "/mnt/c/etc/project",
      ]) {
        expect(() => assertSafeCwd(path)).not.toThrow();
      }
      // `..` that leaves the mount is judged as the path it names.
      expect(() => assertSafeCwd("/mnt/c/../../etc")).toThrow(GuardrailError);
    },
  );
});

describe("assertSafePattern: adversarial inputs", () => {
  test("blocks pattern that is just a dot", () => {
    expect(() => assertSafePattern(".")).not.toThrow(); // "." is a valid name (like .next)
  });

  test("blocks pattern with embedded null byte", () => {
    expect(() => assertSafePattern("node_modules\x00evil")).toThrow(GuardrailError);
  });

  test("blocks pattern starting with /usr", () => {
    expect(() => assertSafePattern("/usr/local/bin")).toThrow(GuardrailError);
  });

  test("allows patterns with hyphens and underscores", () => {
    expect(() => assertSafePattern(".parcel-cache")).not.toThrow();
    expect(() => assertSafePattern(".nyc_output")).not.toThrow();
  });
});

describe("assertSizeLimit", () => {
  test("an absent byte ceiling supports large totals without disabling arithmetic guards", () => {
    expect(() => assertSizeLimit(600 * 1024 ** 3, null, false)).not.toThrow();
    expect(() => assertSizeLimit(1, 0, false)).toThrow();
    expect(() => assertSizeLimit(Number.MAX_SAFE_INTEGER + 1, null, false)).toThrow();
  });
  const TEN_GB = 10 * 1024 ** 3;

  test("does not throw under limit", () => {
    expect(() => assertSizeLimit(TEN_GB - 1, 10, false)).not.toThrow();
  });

  test("throws over limit without --force-large", () => {
    expect(() => assertSizeLimit(TEN_GB + 1, 10, false)).toThrow(GuardrailError);
  });

  test("does not throw over limit with --force-large", () => {
    expect(() => assertSizeLimit(TEN_GB + 1, 10, true)).not.toThrow();
  });

  test("uses configured maxSizeGB (not hardcoded 10)", () => {
    const oneGB = 1 * 1024 ** 3;
    expect(() => assertSizeLimit(oneGB + 1, 1, false)).toThrow(GuardrailError);
    expect(() => assertSizeLimit(oneGB + 1, 2, false)).not.toThrow();
  });
});

for (const vcs of [".git", ".svn", ".hg", ".jj"]) {
  test(`scan target inside ${vcs} is refused before traversal`, () => {
    expect(() => assertSafeCwd(join(tmpdir(), "project", vcs, "objects"))).toThrow(GuardrailError);
  });
}

test.skipIf(process.platform === "win32")(
  "canonical system aliases retain blocked-root policy",
  () => {
    for (const root of ["/bin", "/etc", "/var", "/tmp"]) {
      expect(() => assertSafeCwd(realpathSync(root))).toThrow(GuardrailError);
    }
  },
);

test.skipIf(process.platform === "win32")("proc task magic roots are process-relative", () => {
  for (const leaf of ["cwd", "root", "fd", "fdinfo"]) {
    expect(pathUsesProcessRelativeRoot(`/proc/123/task/456/${leaf}/project`)).toBe(true);
    expect(pathUsesProcessRelativeRoot(`/proc//123//task//456//${leaf}/project`)).toBe(true);
  }
  expect(pathUsesProcessRelativeRoot("/proc/123/task/456/status")).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "literal backslash names remain inside a POSIX root",
  () => {
    const root = join(tmpdir(), "sweep-project");
    expect(isPathWithinRoot(join(root, "..\\x", "node_modules"), root)).toBe(true);
    expect(isPathWithinRoot(join(root, "..", "outside"), root)).toBe(false);
  },
);

test("invalid byte ceilings cannot silently disable size validation", () => {
  for (const ceiling of [NaN, Infinity, -1, Number.MAX_VALUE])
    expect(() => assertSizeLimit(1, ceiling, true)).toThrow("Invalid size");
  expect(() => assertSizeLimit(Number.MAX_SAFE_INTEGER + 1, 600, true)).toThrow("Invalid size");
});

test.skipIf(process.platform === "win32")(
  "target symlink loops are not misreported as missing directories",
  () => {
    const root = mkdtempSync(join(tmpdir(), "sweep-loop-target-"));
    try {
      const loop = join(root, "loop");
      symlinkSync(loop, loop);
      expect(() => assertTargetDirectory(loop)).toThrow(/symlink loop.*ELOOP/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

describe("protected path hints", () => {
  test("the home folder refusal suggests a projects folder instead of 'system root'", () => {
    let message = "";
    try {
      assertSafeCwd(homedir());
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("That is your home folder");
    expect(message).not.toContain("system root");
  });
});
