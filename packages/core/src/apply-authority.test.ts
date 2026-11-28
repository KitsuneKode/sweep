import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  acquireApplyAuthority,
  applyAuthorityDir,
  listApplyAuthorityLocks,
  removeProvenStaleApplyLocks,
  setCleanupTombstonePauseForTest,
  setMountInfoTableForTest,
  setSyncDirHookForTest,
  setSupplementalApplyAuthorityDirsForTest,
  type ApplyOwnerIdentity,
} from "./apply-authority.js";
import { beginApplySession } from "./apply-session.js";
import { isApplyRefusedError } from "./guardrails.js";
import { scanToPlan } from "./engine.js";
import { DEFAULT_CONFIG } from "./config.js";

const roots: string[] = [];
const oldConfig = process.env.SWEEP_CONFIG_DIR;
const oldAuthority = process.env.SWEEP_APPLY_AUTHORITY_DIR;
const oldFault = process.env.SWEEP_FAULT_INJECTION;
const oldHost = process.env.SWEEP_APPLY_HOST_ID;
const oldBoot = process.env.SWEEP_APPLY_BOOT_ID;
afterEach(() => {
  if (oldConfig === undefined) delete process.env.SWEEP_CONFIG_DIR;
  else process.env.SWEEP_CONFIG_DIR = oldConfig;
  if (oldAuthority === undefined) delete process.env.SWEEP_APPLY_AUTHORITY_DIR;
  else process.env.SWEEP_APPLY_AUTHORITY_DIR = oldAuthority;
  if (oldFault === undefined) delete process.env.SWEEP_FAULT_INJECTION;
  else process.env.SWEEP_FAULT_INJECTION = oldFault;
  if (oldHost === undefined) delete process.env.SWEEP_APPLY_HOST_ID;
  else process.env.SWEEP_APPLY_HOST_ID = oldHost;
  if (oldBoot === undefined) delete process.env.SWEEP_APPLY_BOOT_ID;
  else process.env.SWEEP_APPLY_BOOT_ID = oldBoot;
  setSupplementalApplyAuthorityDirsForTest(undefined);
  setMountInfoTableForTest(undefined);
  setSyncDirHookForTest(undefined);
  setCleanupTombstonePauseForTest(undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "sweep-authority-"));
  roots.push(root);
  process.env.SWEEP_CONFIG_DIR = join(root, "config-a");
  process.env.SWEEP_FAULT_INJECTION = "1";
  process.env.SWEEP_APPLY_AUTHORITY_DIR = join(root, "authority");
  return root;
}

function seedTarget(path: string): void {
  mkdirSync(join(path, "node_modules"), { recursive: true });
  writeFileSync(join(path, "node_modules", "payload"), "data");
}

async function planFor(target: string) {
  seedTarget(target);
  return (await scanToPlan(target, DEFAULT_CONFIG)).plan;
}

function ownerPaths(root: string): string[] {
  const sessions = join(root, "authority", "sessions");
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions)
    .filter((name) => name.endsWith(".lock"))
    .map((name) => join(sessions, name));
}

function onlyOwner(root: string): { path: string; owner: ApplyOwnerIdentity } {
  const locks = ownerPaths(root);
  expect(locks).toHaveLength(1);
  return {
    path: locks[0]!,
    owner: JSON.parse(readFileSync(join(locks[0]!, "owner.json"), "utf8")),
  };
}

function writeHolder(root: string): string {
  const helper = join(root, "authority-holder.ts");
  writeFileSync(
    helper,
    `import { acquireApplyAuthority } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
const [target, session, journal, backend] = process.argv.slice(2);
try {
  const lease = acquireApplyAuthority(target, session, journal, backend === "rust" ? "rust" : "js");
  console.log("acquired");
  setTimeout(() => { lease.release(); process.exit(0); }, 5000);
} catch (error) {
  console.error(error && error.refusalCode || error && error.message || String(error));
  process.exit(2);
}
`,
  );
  return helper;
}

function spawnHolder(
  root: string,
  target: string,
  envExtra: Record<string, string> = {},
  backend: "js" | "rust" = "js",
) {
  const child = spawn(
    process.execPath,
    [writeHolder(root), target, randomUUID(), join(root, `journal-${randomUUID()}.jsonl`), backend],
    {
      env: {
        ...process.env,
        SWEEP_APPLY_AUTHORITY_DIR: join(root, "authority"),
        ...envExtra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  return {
    pid: child.pid!,
    async exit() {
      return await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code) => resolve({ code, stdout, stderr }));
        },
      );
    },
    async acquired() {
      const deadline = Date.now() + 5000;
      while (!stdout.includes("acquired")) {
        if (stderr || child.exitCode !== null || Date.now() > deadline)
          throw new Error(`holder did not acquire: stdout=${stdout} stderr=${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    kill(signal: NodeJS.Signals) {
      child.kill(signal);
    },
  };
}

async function deadOwnerFor(
  root: string,
  target: string,
  kind: ApplyOwnerIdentity["kind"],
): Promise<ApplyOwnerIdentity> {
  const holder = spawnHolder(root, target);
  await holder.acquired();
  holder.kill("SIGKILL");
  await holder.exit();
  const lock = onlyOwner(root);
  const owner = {
    ...lock.owner,
    kind,
    sessionId: randomUUID(),
  } as ApplyOwnerIdentity;
  rmSync(lock.path, { recursive: true, force: true });
  return owner;
}

function probeUserNamespaceMounts(): boolean {
  if (process.platform !== "linux") return false;
  const probe = mkdtempSync(join(tmpdir(), "sweep-userns-probe-"));
  try {
    const data = join(probe, "data");
    const alias = join(probe, "alias");
    mkdirSync(data);
    mkdirSync(alias);
    const script = `const { execFileSync } = require("node:child_process");
const { mkdirSync } = require("node:fs");
const data = ${JSON.stringify(data)};
const alias = ${JSON.stringify(alias)};
execFileSync("mount", ["-t", "tmpfs", "none", data]);
mkdirSync(data + "/work/project", { recursive: true });
execFileSync("mount", ["--bind", data + "/work/project", alias]);
execFileSync("umount", [alias]);
execFileSync("umount", [data]);
`;
    const result = spawnSync("unshare", ["-Urm", process.execPath, "-e", script], {
      encoding: "utf8",
      timeout: 5_000,
    });
    return result.status === 0;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

// GitHub-hosted Linux sometimes disables unprivileged user namespaces. Probe
// the actual tmpfs+bind capability once so these tests skip instead of
// reporting a product failure on kernels that cannot perform the required
// isolated mount operations.
const userNamespaceMountsAvailable = probeUserNamespaceMounts();

test("the default authority namespace does not depend on HOME or XDG shell overrides", () => {
  const saved = {
    override: process.env.SWEEP_APPLY_AUTHORITY_DIR,
    runtime: process.env.XDG_RUNTIME_DIR,
    cache: process.env.XDG_CACHE_HOME,
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
  };
  try {
    delete process.env.SWEEP_APPLY_AUTHORITY_DIR;
    process.env.XDG_RUNTIME_DIR = join(tmpdir(), "runtime-one");
    process.env.XDG_CACHE_HOME = join(tmpdir(), "cache-one");
    process.env.HOME = join(tmpdir(), "home-one");
    process.env.USERPROFILE = join(tmpdir(), "profile-one");
    const first = applyAuthorityDir();
    process.env.XDG_RUNTIME_DIR = join(tmpdir(), "runtime-two");
    process.env.XDG_CACHE_HOME = join(tmpdir(), "cache-two");
    process.env.HOME = join(tmpdir(), "home-two");
    process.env.USERPROFILE = join(tmpdir(), "profile-two");
    expect(applyAuthorityDir()).toBe(first);
    expect(first).not.toContain("home-one");
    expect(first).not.toContain("home-two");
    expect(first).not.toContain("profile-one");
    expect(first).not.toContain("profile-two");
    if (process.platform === "linux") {
      let passwd = "";
      try {
        passwd = execFileSync("getent", ["passwd", String(process.getuid!())], {
          encoding: "utf8",
        }).trim();
      } catch {
        passwd = readFileSync("/etc/passwd", "utf8")
          .split("\n")
          .find((line) => Number(line.split(":")[2]) === process.getuid!())!;
      }
      const accountHome = passwd.split(":")[5]!;
      expect(first).toBe(join(accountHome, ".local", "state", "sweep", "apply-authority"));
    }
    if (process.platform === "darwin") {
      const username = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();
      const account = execFileSync(
        "/usr/bin/dscl",
        [".", "-read", `/Users/${username}`, "NFSHomeDirectory"],
        { encoding: "utf8" },
      );
      const accountHome = account.match(/NFSHomeDirectory:\s*(.+)/)?.[1]?.trim();
      if (!accountHome) throw new Error(`Could not resolve macOS account home: ${account}`);
      expect(first).toBe(
        join(accountHome, "Library", "Application Support", "sweep", "apply-authority"),
      );
    }
  } finally {
    for (const [key, value] of [
      ["SWEEP_APPLY_AUTHORITY_DIR", saved.override],
      ["XDG_RUNTIME_DIR", saved.runtime],
      ["XDG_CACHE_HOME", saved.cache],
      ["HOME", saved.home],
      ["USERPROFILE", saved.userProfile],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test.skipIf(process.platform !== "win32")(
  "Windows authority namespace ignores USERPROFILE in separate shells",
  () => {
    const root = mkdtempSync(join(tmpdir(), "sweep-windows-authority-"));
    roots.push(root);
    const helper = join(root, "authority-path.ts");
    writeFileSync(
      helper,
      `import { applyAuthorityDir } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
console.log(applyAuthorityDir());
`,
    );
    const readWithProfile = (profile: string) => {
      const result = spawnSync(process.execPath, [helper], {
        encoding: "utf8",
        env: { ...process.env, USERPROFILE: profile },
        timeout: 15_000,
      });
      if (result.status !== 0)
        throw new Error(`authority resolver failed: ${result.stderr || result.stdout}`);
      return result.stdout.trim();
    };
    const first = readWithProfile(join(root, "profile-one"));
    const second = readWithProfile(join(root, "profile-two"));
    expect(second).toBe(first);
    expect(first).not.toContain("profile-one");
    expect(first).not.toContain("profile-two");
    expect(first.replaceAll("\\", "/").toLowerCase().endsWith("sweep/apply-authority")).toBe(true);
  },
  30_000,
);

test("legacy runtime authority locations are scanned without becoming authoritative", async () => {
  const root = fixture();
  const legacy = join(root, "legacy-runtime-authority");
  const canonical = join(root, "authority");
  setSupplementalApplyAuthorityDirsForTest([legacy]);
  const target = join(root, "project");
  await planFor(target);
  const holder = spawnHolder(root, target, { SWEEP_APPLY_AUTHORITY_DIR: legacy });
  await holder.acquired();
  try {
    expect(applyAuthorityDir()).toBe(canonical);
    const scanned = listApplyAuthorityLocks();
    expect(
      scanned.some(
        (lock) => lock.kind === "apply" && lock.path.startsWith(join(legacy, "sessions")),
      ),
    ).toBe(true);
    expect(() =>
      acquireApplyAuthority(target, randomUUID(), join(root, "new-journal.jsonl"), "js"),
    ).toThrow(/overlaps this canonical target/);
    expect(
      readdirSync(join(legacy, "sessions")).filter((name) => name.endsWith(".lock")),
    ).toHaveLength(1);
  } finally {
    holder.kill("SIGKILL");
    await holder.exit();
  }
}, 10_000);

test("apply-unlock scans supplemental legacy locks without writing there", () => {
  const root = fixture();
  const legacy = join(root, "legacy-runtime-authority");
  const legacyLock = join(legacy, "sessions", "incomplete.lock");
  mkdirSync(legacyLock, { recursive: true });
  const oldTime = new Date(Date.now() - 31_000);
  utimesSync(legacyLock, oldTime, oldTime);
  setSupplementalApplyAuthorityDirsForTest([legacy]);

  expect(removeProvenStaleApplyLocks().removed).toEqual([legacyLock]);
  expect(existsSync(legacyLock)).toBe(false);
  expect(applyAuthorityDir()).toBe(join(root, "authority"));
});

test("the authority path override is refused without the explicit fault-injection gate", () => {
  const root = mkdtempSync(join(tmpdir(), "sweep-authority-override-"));
  roots.push(root);
  const saved = {
    authority: process.env.SWEEP_APPLY_AUTHORITY_DIR,
    fault: process.env.SWEEP_FAULT_INJECTION,
  };
  try {
    process.env.SWEEP_APPLY_AUTHORITY_DIR = join(root, "authority");
    delete process.env.SWEEP_FAULT_INJECTION;
    expect(() => applyAuthorityDir()).toThrow(/test-only fault-injection override/);
  } finally {
    if (saved.authority === undefined) delete process.env.SWEEP_APPLY_AUTHORITY_DIR;
    else process.env.SWEEP_APPLY_AUTHORITY_DIR = saved.authority;
    if (saved.fault === undefined) delete process.env.SWEEP_FAULT_INJECTION;
    else process.env.SWEEP_FAULT_INJECTION = saved.fault;
  }
});

test("same canonical root conflicts across different config dirs, then releases", async () => {
  const root = fixture();
  const target = join(root, "project");
  const plan = await planFor(target);
  const first = beginApplySession(plan, "js");
  process.env.SWEEP_CONFIG_DIR = join(root, "config-b");
  expect(() => beginApplySession(plan, "js")).toThrow(/overlaps this canonical target/);
  first.close();
  const second = beginApplySession(plan, "js");
  second.close();
});

test("ancestor and descendant canonical roots conflict while disjoint roots can run together", async () => {
  const root = fixture();
  const parentTarget = join(root, "parent");
  const childTarget = join(parentTarget, "child");
  const otherTarget = join(root, "other");
  mkdirSync(childTarget, { recursive: true });
  const parentPlan = await planFor(parentTarget);
  const childPlan = await planFor(childTarget);
  const otherPlan = await planFor(otherTarget);

  const parent = beginApplySession(parentPlan, "js");
  expect(() => beginApplySession(childPlan, "js")).toThrow(/overlaps this canonical target/);
  const disjoint = beginApplySession(otherPlan, "js");
  disjoint.close();
  parent.close();

  const child = beginApplySession(childPlan, "js");
  expect(() => beginApplySession(parentPlan, "js")).toThrow(/overlaps this canonical target/);
  child.close();
});

test.skipIf(process.platform === "win32")(
  "symlink aliases of the same canonical root conflict",
  async () => {
    const root = fixture();
    const real = join(root, "real");
    const plan = await planFor(real);
    const alias = join(root, "alias");
    symlinkSync(real, alias, "dir");
    const first = beginApplySession(plan, "js");
    const aliasedPlan = { ...plan, targetDir: alias };
    expect(() => beginApplySession(aliasedPlan, "js")).toThrow(/overlaps this canonical target/);
    first.close();
  },
);

test("two concurrent overlapping acquisitions admit exactly one owner", async () => {
  const root = fixture();
  const target = join(root, "project");
  seedTarget(target);
  const first = spawnHolder(root, target);
  const second = spawnHolder(root, target);
  const [a, b] = await Promise.all([first.exit(), second.exit()]);
  expect([a.code, b.code].sort()).toEqual([0, 2]);
  expect(a.stderr + b.stderr).toContain("apply_busy");
}, 10_000);

test("a crashed owner requires explicit proof, then guided takeover admits a new apply", async () => {
  const root = fixture();
  const target = join(root, "project");
  const plan = await planFor(target);
  const holder = spawnHolder(root, target);
  await holder.acquired();
  holder.kill("SIGKILL");
  await holder.exit();

  expect(() => beginApplySession(plan, "js")).toThrow(/overlaps this canonical target/);
  expect(removeProvenStaleApplyLocks().removed).toHaveLength(1);
  const next = beginApplySession(plan, "js");
  next.close();
}, 10_000);

test("pid reuse with mismatched start or executable keeps the lock", async () => {
  const root = fixture();
  const target = join(root, "project");
  const plan = await planFor(target);
  const holder = spawnHolder(root, target);
  await holder.acquired();
  holder.kill("SIGKILL");
  await holder.exit();
  const lock = onlyOwner(root);
  lock.owner.pid = process.pid;
  lock.owner.processStartTicks = 1;
  lock.owner.executable = join(root, "different-installed-sweep");
  writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));

  const result = removeProvenStaleApplyLocks();
  expect(result.removed).toHaveLength(0);
  expect(result.kept[0]?.reason).toContain("uncertain");
  expect(() => beginApplySession(plan, "js")).toThrow(/overlaps this canonical target/);
}, 10_000);

test("a known reboot boundary permits guided takeover but a different host does not", async () => {
  const root = fixture();
  const target = join(root, "project");
  await planFor(target);
  const host = `machine:test-host-${randomUUID()}`;
  const boot = randomUUID();
  process.env.SWEEP_APPLY_HOST_ID = host;
  process.env.SWEEP_APPLY_BOOT_ID = boot;
  const controlled = { SWEEP_APPLY_HOST_ID: host, SWEEP_APPLY_BOOT_ID: boot };

  const crashed = spawnHolder(root, target, controlled);
  await crashed.acquired();
  crashed.kill("SIGKILL");
  await crashed.exit();
  let lock = onlyOwner(root);
  expect(lock.owner.hostId).toBe(host);
  lock.owner.bootId = randomUUID();
  writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));
  expect(removeProvenStaleApplyLocks().removed).toEqual([lock.path]);

  const foreign = spawnHolder(root, target, controlled);
  await foreign.acquired();
  foreign.kill("SIGKILL");
  await foreign.exit();
  lock = onlyOwner(root);
  lock.owner.hostId = "machine:different-host";
  writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));
  const result = removeProvenStaleApplyLocks();
  expect(result.removed).toHaveLength(0);
  expect(result.kept[0]?.path).toBe(lock.path);
}, 10_000);

test("a changed boot never unlocks weak-host or different-user ownership", async () => {
  for (const scenario of ["weak-host", "different-user"] as const) {
    const root = fixture();
    const target = join(root, "project");
    await planFor(target);
    const host =
      scenario === "weak-host" ? "hostname:shared-filesystem" : `machine:test-host-${randomUUID()}`;
    const boot = randomUUID();
    process.env.SWEEP_APPLY_HOST_ID = host;
    process.env.SWEEP_APPLY_BOOT_ID = boot;
    const holder = spawnHolder(root, target, {
      SWEEP_APPLY_HOST_ID: host,
      SWEEP_APPLY_BOOT_ID: boot,
    });
    await holder.acquired();
    holder.kill("SIGKILL");
    await holder.exit();
    const lock = onlyOwner(root);
    expect(lock.owner.hostId).toBe(host);
    lock.owner.bootId = randomUUID();
    if (scenario === "different-user") lock.owner.uid = "different-user";
    writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));

    const result = removeProvenStaleApplyLocks();
    expect(result.removed).toHaveLength(0);
    expect(result.kept[0]?.path).toBe(lock.path);
    expect(result.kept[0]?.reason).toContain("uncertain");
  }
}, 10_000);

test.skipIf(process.platform === "win32")(
  "a suspended owner is still live and is never taken over",
  async () => {
    const root = fixture();
    const target = join(root, "project");
    await planFor(target);
    const holder = spawnHolder(root, target);
    await holder.acquired();
    holder.kill("SIGSTOP");
    try {
      const expected = onlyOwner(root).owner.hostId.startsWith("machine:")
        ? "owner is live"
        : "owner proof is uncertain";
      const result = removeProvenStaleApplyLocks();
      expect(result.removed).toHaveLength(0);
      expect(result.kept[0]?.reason).toBe(expected);
    } finally {
      holder.kill("SIGCONT");
      holder.kill("SIGKILL");
      await holder.exit();
    }
  },
  10_000,
);

test.skipIf(process.platform !== "darwin" && process.platform !== "win32")(
  "owner proof never executes proof tools planted in PATH or the working directory",
  async () => {
    const root = fixture();
    process.env.SWEEP_APPLY_HOST_ID = "machine:planted-proof-test";
    process.env.SWEEP_APPLY_BOOT_ID = "planted-proof-boot";
    const target = join(root, "project");
    const plan = await planFor(target);
    const planted = join(root, "planted-bin");
    const marker = join(root, "planted-executed");
    mkdirSync(planted);
    for (const name of ["powershell.exe", "powershell", "python3", "lsof"]) {
      writeFileSync(
        join(planted, name),
        `#!/bin/sh\necho executed >${JSON.stringify(marker)}\nexit 1\n`,
      );
      chmodSync(join(planted, name), 0o700);
    }
    const oldPath = process.env.PATH;
    const oldCwd = process.cwd();
    process.env.PATH = planted + delimiter + (oldPath ?? "");
    process.chdir(planted);
    try {
      const session = beginApplySession(plan, "js");
      try {
        const result = removeProvenStaleApplyLocks();
        expect(result.removed).toHaveLength(0);
        expect(result.kept[0]?.reason).toBe("owner is live");
      } finally {
        session.close();
      }
    } finally {
      process.chdir(oldCwd);
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
    expect(existsSync(marker)).toBe(false);
  },
  10_000,
);

test("a rust owner without a registered destructive child remains uncertain", async () => {
  const root = fixture();
  const target = join(root, "project");
  const plan = await planFor(target);
  const holder = spawnHolder(root, target, {}, "rust");
  await holder.acquired();
  holder.kill("SIGKILL");
  await holder.exit();

  const result = removeProvenStaleApplyLocks();
  expect(result.removed).toHaveLength(0);
  expect(result.kept[0]?.reason).toContain("uncertain");
  expect(() => beginApplySession(plan, "rust")).toThrow(/overlaps this canonical target/);
}, 10_000);

test("a rust owner is removable only after every registered destructive child is gone", async () => {
  const root = fixture();
  const target = join(root, "project");
  await planFor(target);
  const holder = spawnHolder(root, target, {}, "rust");
  await holder.acquired();
  holder.kill("SIGKILL");
  await holder.exit();

  const liveChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    stdio: "ignore",
  });
  try {
    const lock = onlyOwner(root);
    lock.owner.childProcesses = [
      {
        pid: liveChild.pid!,
        ...(process.platform === "linux"
          ? {
              processStartTicks: Number(
                readFileSync(`/proc/${liveChild.pid!}/stat`, "utf8")
                  .slice(readFileSync(`/proc/${liveChild.pid!}/stat`, "utf8").lastIndexOf(") ") + 2)
                  .trim()
                  .split(/\s+/)[19],
              ),
            }
          : {}),
        executable: process.execPath,
        recordedAt: new Date().toISOString(),
      },
    ];
    writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));
    expect(removeProvenStaleApplyLocks().removed).toHaveLength(0);
    expect(removeProvenStaleApplyLocks().kept[0]?.reason).toBe(
      process.platform === "linux" ? "owner is live" : "owner proof is uncertain",
    );
  } finally {
    liveChild.kill("SIGKILL");
    await new Promise((resolve) => liveChild.once("close", resolve));
  }

  const lock = onlyOwner(root);
  expect(removeProvenStaleApplyLocks().removed).toEqual([lock.path]);
}, 10_000);

test.skipIf(process.platform !== "linux")(
  "a different pid namespace never proves an owner absent",
  async () => {
    const root = fixture();
    const target = join(root, "project");
    await planFor(target);
    const holder = spawnHolder(root, target);
    await holder.acquired();
    holder.kill("SIGKILL");
    await holder.exit();
    const lock = onlyOwner(root);
    expect(lock.owner.pidNamespace).toBeDefined();
    lock.owner.pidNamespace = "1:2";
    writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));
    const result = removeProvenStaleApplyLocks();
    expect(result.removed).toHaveLength(0);
    expect(result.kept[0]?.reason).toBe("owner proof is uncertain");
  },
  10_000,
);

test("changed uid and malformed owner records remain conservative", async () => {
  const root = fixture();
  const target = join(root, "project");
  const plan = await planFor(target);
  const holder = spawnHolder(root, target);
  await holder.acquired();
  holder.kill("SIGKILL");
  await holder.exit();
  const lock = onlyOwner(root);
  lock.owner.uid = "elevated-or-different-user";
  writeFileSync(join(lock.path, "owner.json"), JSON.stringify(lock.owner));
  expect(removeProvenStaleApplyLocks().removed).toHaveLength(0);
  expect(() => beginApplySession(plan, "js")).toThrow(/overlaps this canonical target/);

  writeFileSync(join(lock.path, "owner.json"), "not json");
  const recent = removeProvenStaleApplyLocks();
  expect(recent.removed).toHaveLength(0);
  expect(recent.kept[0]?.reason).toContain("unreadable or invalid");
  const oldTime = new Date(Date.now() - 31_000);
  utimesSync(lock.path, oldTime, oldTime);
  const aged = removeProvenStaleApplyLocks();
  expect(aged.removed).toHaveLength(0);
  expect(aged.kept[0]?.reason).toContain("unreadable or invalid");
}, 10_000);

test("a claimed registry tombstone is invisible to a concurrent cleanup", () => {
  const root = fixture();
  const authority = join(root, "authority");
  const registryLock = join(authority, "registry.lock");
  mkdirSync(authority, { recursive: true });
  writeFileSync(registryLock, "{}");
  chmodSync(authority, 0o700);

  // Deterministically model cleanup A after its atomic compare-and-delete
  // claim but before removal finishes. Cleanup B must not remove a marker or
  // file separately, nor leave an ownerless registry lock behind.
  const tombstone = `${registryLock}.tombstone-test-cleanup-a`;
  renameSync(registryLock, tombstone);
  const concurrent = removeProvenStaleApplyLocks();
  expect(concurrent.removed).toHaveLength(0);
  expect(concurrent.kept).toHaveLength(0);
  expect(existsSync(registryLock)).toBe(false);
  expect(existsSync(tombstone)).toBe(true);

  // Cleanup A owns the renamed inode privately and can finish without any
  // visible intermediate registry.lock path for cleanup B to race.
  rmSync(tombstone, { force: true });
  expect(existsSync(registryLock)).toBe(false);
  expect(existsSync(tombstone)).toBe(false);
});

test("two concurrent cleanups cannot expose or delete the same lock separately", async () => {
  const root = fixture();
  const authority = join(root, "authority");
  const sessions = join(authority, "sessions");
  const sessionLock = join(sessions, "many-entries.lock");
  mkdirSync(sessionLock, { recursive: true });
  chmodSync(authority, 0o700);
  // Enough zero-length entries make cleanup A's post-claim deletion window
  // observable without meaningfully consuming disk. Cleanup B is synchronized
  // to the tombstone state rather than to a timing guess.
  for (let index = 0; index < 2_000; index++)
    writeFileSync(join(sessionLock, `entry-${index}`), "");
  const oldTime = new Date(Date.now() - 31_000);
  utimesSync(sessionLock, oldTime, oldTime);
  const helper = join(root, "cleanup-race-helper.ts");
  writeFileSync(
    helper,
    `import { removeProvenStaleApplyLocks, setCleanupTombstonePauseForTest } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
const [authority] = process.argv.slice(2);
process.env.SWEEP_APPLY_AUTHORITY_DIR = authority;
setCleanupTombstonePauseForTest(() => {
  const end = Date.now() + 400;
  while (Date.now() < end) {}
});
console.log(JSON.stringify(removeProvenStaleApplyLocks()));
`,
  );
  const child = spawn(process.execPath, [helper, authority], {
    env: { ...process.env, SWEEP_FAULT_INJECTION: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  let concurrent: ReturnType<typeof removeProvenStaleApplyLocks> | undefined;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const names = existsSync(sessions) ? readdirSync(sessions) : [];
    if (names.some((name) => name.startsWith("many-entries.lock.tombstone-"))) {
      concurrent = removeProvenStaleApplyLocks();
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(concurrent, `cleanup tombstone was not observed; stderr=${stderr}`).toBeDefined();
  expect(await exited).toBe(0);
  expect(stderr).toBe("");
  const first = JSON.parse(stdout) as ReturnType<typeof removeProvenStaleApplyLocks>;
  expect(first.removed).toEqual([sessionLock]);
  expect(concurrent!.removed).toHaveLength(0);
  expect(existsSync(sessionLock)).toBe(false);
  expect(readdirSync(sessions).filter((name) => name.startsWith("many-entries.lock"))).toEqual([]);
}, 10_000);

test("a concurrent cleanup cannot move a replacement registry mutex", async () => {
  const root = fixture();
  const target = join(root, "project");
  await planFor(target);
  const deadOwner = await deadOwnerFor(root, target, "registry");
  const authority = join(root, "authority");
  const registryLock = join(authority, "registry.lock");
  writeFileSync(registryLock, JSON.stringify(deadOwner));
  chmodSync(authority, 0o700);
  const helper = join(root, "registry-cleanup-race-helper.ts");
  writeFileSync(
    helper,
    `import { removeProvenStaleApplyLocks, setCleanupTombstonePauseForTest } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
const [authority] = process.argv.slice(2);
process.env.SWEEP_APPLY_AUTHORITY_DIR = authority;
setCleanupTombstonePauseForTest(() => {
  const end = Date.now() + 400;
  while (Date.now() < end) {}
});
console.log(JSON.stringify(removeProvenStaleApplyLocks()));
`,
  );
  const child = spawn(process.execPath, [helper, authority], {
    env: { ...process.env, SWEEP_FAULT_INJECTION: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  let concurrent: ReturnType<typeof removeProvenStaleApplyLocks> | undefined;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const names = existsSync(authority) ? readdirSync(authority) : [];
    if (names.some((name) => name.startsWith("registry.lock.tombstone-"))) {
      const replacement = {
        ...deadOwner,
        pid: process.pid,
        executable: process.execPath,
        sessionId: randomUUID(),
        createdAt: new Date().toISOString(),
      };
      writeFileSync(registryLock, JSON.stringify(replacement), { mode: 0o600 });
      concurrent = removeProvenStaleApplyLocks();
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(concurrent, `registry cleanup tombstone was not observed; stderr=${stderr}`).toBeDefined();
  expect(await exited).toBe(0);
  expect(stderr).toBe("");
  const first = JSON.parse(stdout) as ReturnType<typeof removeProvenStaleApplyLocks>;
  expect(first.removed).toEqual([registryLock]);
  expect(concurrent!.removed).toHaveLength(0);
  expect(existsSync(registryLock)).toBe(true);
  expect(JSON.parse(readFileSync(registryLock, "utf8")).pid).toBe(process.pid);
}, 10_000);

test("an owner appearing in a tombstoned incomplete lock restores that lock", async () => {
  const root = fixture();
  const authority = join(root, "authority");
  const sessions = join(authority, "sessions");
  const sessionLock = join(sessions, "incomplete.lock");
  mkdirSync(sessionLock, { recursive: true });
  chmodSync(authority, 0o700);
  const oldTime = new Date(Date.now() - 31_000);
  utimesSync(sessionLock, oldTime, oldTime);
  const helper = join(root, "owner-appears-cleanup-helper.ts");
  writeFileSync(
    helper,
    `import { removeProvenStaleApplyLocks, setCleanupTombstonePauseForTest } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
const [authority] = process.argv.slice(2);
process.env.SWEEP_APPLY_AUTHORITY_DIR = authority;
setCleanupTombstonePauseForTest(() => {
  const end = Date.now() + 400;
  while (Date.now() < end) {}
});
console.log(JSON.stringify(removeProvenStaleApplyLocks()));
`,
  );
  const child = spawn(process.execPath, [helper, authority], {
    env: { ...process.env, SWEEP_FAULT_INJECTION: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  const deadline = Date.now() + 5_000;
  let tombstone: string | undefined;
  while (Date.now() < deadline) {
    tombstone = readdirSync(sessions).find((name) => name.startsWith("incomplete.lock.tombstone-"));
    if (tombstone) break;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(tombstone, `ownerless lock tombstone was not observed; stderr=${stderr}`).toBeDefined();
  writeFileSync(join(sessions, tombstone!, "owner.json"), "{}");
  expect(await exited).toBe(0);
  expect(stderr).toBe("");
  const first = JSON.parse(stdout) as ReturnType<typeof removeProvenStaleApplyLocks>;
  expect(first.removed).toHaveLength(0);
  expect(first.kept[0]?.reason).toContain("owner appeared");
  expect(existsSync(join(sessionLock, "owner.json"))).toBe(true);
}, 10_000);

test("a stale cleanup mutex blocks automatic cleanup for manual inspection", () => {
  const root = fixture();
  const authority = join(root, "authority");
  const cleanupLock = join(authority, "cleanup.lock");
  const sessionLock = join(authority, "sessions", "incomplete.lock");
  mkdirSync(sessionLock, { recursive: true });
  mkdirSync(cleanupLock, { recursive: true });
  chmodSync(authority, 0o700);
  const oldTime = new Date(Date.now() - 31_000);
  utimesSync(sessionLock, oldTime, oldTime);
  utimesSync(cleanupLock, oldTime, oldTime);

  const result = removeProvenStaleApplyLocks();
  expect(result.removed).toHaveLength(0);
  expect(result.kept).toEqual([
    {
      path: cleanupLock,
      reason:
        "cleanup mutex is present; inspect it and remove it manually only after proving no apply-unlock is running",
    },
  ]);
  expect(existsSync(sessionLock)).toBe(true);
  expect(existsSync(cleanupLock)).toBe(true);
});

test("failed owner publication rolls back before acquire can abandon a session lock", async () => {
  const root = fixture();
  const target = join(root, "project");
  await planFor(target);
  let injected = false;
  setSyncDirHookForTest((path) => {
    if (!injected && path.includes("sessions")) {
      injected = true;
      throw new Error("injected sync failure");
    }
  });
  expect(() =>
    acquireApplyAuthority(target, randomUUID(), join(root, "journal.jsonl"), "js"),
  ).toThrow(/injected sync failure/);
  expect(injected).toBe(true);
  expect(ownerPaths(root)).toEqual([]);
});

test("session ids cannot escape the sessions directory as path segments", async () => {
  const root = fixture();
  const target = join(root, "project");
  await planFor(target);
  expect(() =>
    acquireApplyAuthority(target, "../hidden", join(root, "journal.jsonl"), "js"),
  ).toThrow(/safe path segment/);
});

test("apply-unlock removes only stale incomplete session locks and keeps ownerless registry locks", () => {
  const root = fixture();
  const authority = join(root, "authority");
  const sessions = join(authority, "sessions");
  const sessionLock = join(sessions, "incomplete.lock");
  const registryLock = join(authority, "registry.lock");
  mkdirSync(sessionLock, { recursive: true });
  mkdirSync(registryLock, { recursive: true });
  chmodSync(authority, 0o700);
  const recent = removeProvenStaleApplyLocks();
  expect(recent.removed).toHaveLength(0);
  expect(recent.kept.length).toBe(2);
  const oldTime = new Date(Date.now() - 31_000);
  utimesSync(sessionLock, oldTime, oldTime);
  utimesSync(registryLock, oldTime, oldTime);
  const result = removeProvenStaleApplyLocks();
  expect(result.removed).toEqual([sessionLock]);
  expect(result.kept[0]?.path).toBe(registryLock);
  expect(result.kept[0]?.reason).toContain("ownerless registry mutex");
  expect(existsSync(sessionLock)).toBe(false);
  expect(existsSync(registryLock)).toBe(true);
});

test.skipIf(process.platform !== "linux")(
  "mount-source overflow fails closed in both acquisition orders",
  () => {
    const root = fixture();
    const data = join(root, "data");
    const dataWork = join(data, "work");
    const alias = join(root, "alias");
    mkdirSync(join(dataWork, "project"), { recursive: true });
    mkdirSync(alias);
    const lines: string[] = [];
    for (let index = 0; index < 64; index++)
      lines.push(`${index + 10} 1 8:1 / ${join(root, `view-${index}`)} rw - tmpfs tmpfs rw`);
    lines.push(`100 1 8:1 / ${data} rw - tmpfs tmpfs rw`);
    lines.push(`101 1 8:1 /work/project ${alias} rw - tmpfs tmpfs rw`);
    setMountInfoTableForTest(lines.join("\n") + "\n");

    const conflicts = (firstTarget: string, secondTarget: string, tag: string) => {
      const first = acquireApplyAuthority(
        firstTarget,
        `${tag}-first`,
        join(root, `${tag}-first.jsonl`),
        "js",
      );
      try {
        try {
          const second = acquireApplyAuthority(
            secondTarget,
            `${tag}-second`,
            join(root, `${tag}-second.jsonl`),
            "js",
          );
          second.release();
          return false;
        } catch (error) {
          if (
            !isApplyRefusedError(error) ||
            error.refusalCode !== "apply_busy" ||
            !error.message.includes("overlaps this canonical target")
          )
            throw error;
          return true;
        }
      } finally {
        first.release();
      }
    };
    expect(conflicts(dataWork, alias, "forward")).toBe(true);
    expect(conflicts(alias, dataWork, "reverse")).toBe(true);
  },
);

test.skipIf(!userNamespaceMountsAvailable)(
  "a bind-mounted descendant conflicts across disjoint canonical paths in a user namespace",
  () => {
    const root = fixture();
    const target = join(root, "work");
    const alias = join(root, "alias");
    mkdirSync(join(target, "project"), { recursive: true });
    mkdirSync(alias);
    const helper = join(root, "bind-overlap-helper.ts");
    writeFileSync(
      helper,
      `import { execFileSync } from "node:child_process";
import { acquireApplyAuthority } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
import { isApplyRefusedError } from ${JSON.stringify(join(import.meta.dir, "guardrails.ts"))};
const [authority, target, alias] = process.argv.slice(2);
process.env.SWEEP_APPLY_AUTHORITY_DIR = authority;
execFileSync("mount", ["--bind", target + "/project", alias]);
try {
  const first = acquireApplyAuthority(target, "first-lock", authority + "/first.jsonl", "js");
  let conflict = false;
  try {
    const second = acquireApplyAuthority(alias, "second-lock", authority + "/second.jsonl", "js");
    second.release();
  } catch (error) {
    if (!isApplyRefusedError(error) || error.refusalCode !== "apply_busy" || !error.message.includes("overlaps this canonical target")) throw error;
    conflict = true;
  }
  first.release();
  console.log(conflict ? "conflict" : "no-conflict");
} finally {
  execFileSync("umount", [alias]);
}
`,
    );
    const result = spawnSync(
      "unshare",
      ["-Urm", process.execPath, helper, join(root, "authority"), target, alias],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (result.status !== 0)
      throw new Error(`user-namespace helper failed: ${result.stderr || result.stdout}`);
    expect(result.stdout.trim()).toBe("conflict");
  },
  10_000,
);

test.skipIf(!userNamespaceMountsAvailable)(
  "a nested filesystem bind mount resolves its source in both acquisition orders",
  () => {
    const root = fixture();
    const data = join(root, "data");
    const dataWork = join(data, "work");
    const alias = join(root, "alias");
    mkdirSync(data, { recursive: true });
    mkdirSync(alias);
    const helper = join(root, "nested-bind-overlap-helper.ts");
    writeFileSync(
      helper,
      `import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { acquireApplyAuthority } from ${JSON.stringify(join(import.meta.dir, "apply-authority.ts"))};
import { isApplyRefusedError } from ${JSON.stringify(join(import.meta.dir, "guardrails.ts"))};
const [authority, data, dataWork, alias] = process.argv.slice(2);
process.env.SWEEP_APPLY_AUTHORITY_DIR = authority;
function conflicts(firstTarget, secondTarget, tag) {
  const first = acquireApplyAuthority(firstTarget, tag + "-first", authority + "/" + tag + "-first.jsonl", "js");
  try {
    try {
      const second = acquireApplyAuthority(secondTarget, tag + "-second", authority + "/" + tag + "-second.jsonl", "js");
      second.release();
      return false;
    } catch (error) {
      if (!isApplyRefusedError(error) || error.refusalCode !== "apply_busy" || !error.message.includes("overlaps this canonical target")) throw error;
      return true;
    }
  } finally {
    first.release();
  }
}
execFileSync("mount", ["-t", "tmpfs", "none", data]);
let aliasMounted = false;
try {
  mkdirSync(join(dataWork, "project"), { recursive: true });
  execFileSync("mount", ["--bind", join(dataWork, "project"), alias]);
  aliasMounted = true;
  const forward = conflicts(dataWork, alias, "forward");
  const reverse = conflicts(alias, dataWork, "reverse");
  console.log(JSON.stringify({ forward, reverse }));
} finally {
  if (aliasMounted) execFileSync("umount", [alias]);
  execFileSync("umount", [data]);
}
`,
    );
    const result = spawnSync(
      "unshare",
      ["-Urm", process.execPath, helper, join(root, "authority"), data, dataWork, alias],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (result.status !== 0)
      throw new Error(`user-namespace helper failed: ${result.stderr || result.stdout}`);
    expect(JSON.parse(result.stdout.trim())).toEqual({ forward: true, reverse: true });
  },
  10_000,
);
