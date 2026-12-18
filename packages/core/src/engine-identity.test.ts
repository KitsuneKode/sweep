import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertEngineContent,
  assertEngineUnchanged,
  assertSpawnedEngine,
  captureEngineIdentity,
  engineTrustIssue,
  EngineIdentityError,
  inspectEngineFile,
} from "./engine-identity.js";

let root: string;
const previousScriptOptIn = process.env.SWEEP_ALLOW_SCRIPT_ENGINE;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sweep-engine-identity-")));
  // Most fixtures here are `#!` scripts; the opt-in test removes this.
  process.env.SWEEP_ALLOW_SCRIPT_ENGINE = "1";
});

afterEach(() => {
  if (previousScriptOptIn === undefined) delete process.env.SWEEP_ALLOW_SCRIPT_ENGINE;
  else process.env.SWEEP_ALLOW_SCRIPT_ENGINE = previousScriptOptIn;
  // Windows keeps an executable's image locked briefly after its process ends.
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function identityIssue(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(EngineIdentityError);
    return (error as EngineIdentityError).issue;
  }
}

/** A small native executable to copy, per platform. */
function nativeSample(): string {
  if (process.platform === "win32") {
    return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe");
  }
  return realpathSync("/bin/sleep");
}

test("identity pins the resolved file, its contents and its kind", () => {
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  expect(identity.path).toBe(realpathSync(engine));
  expect(identity.sha256).toBe(createHash("sha256").update(readFileSync(engine)).digest("hex"));
  expect(identity.nativeImage).toBe(false);
  expect(captureEngineIdentity(nativeSample()).nativeImage).toBe(true);
  expect(() => assertEngineUnchanged(identity)).not.toThrow();
});

test("a file renamed over the engine path is a different engine", () => {
  const engine = join(root, "engine");
  const replacement = join(root, "replacement");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  writeFileSync(replacement, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  renameSync(replacement, engine);
  expect(identityIssue(() => assertEngineUnchanged(identity))).toBe("changed");
});

test("rewriting the engine in place is a different engine", () => {
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  // A different length: the size shows it whatever the timestamp granularity.
  writeFileSync(engine, "#!/bin/sh\nexit 10\n");
  expect(identityIssue(() => assertEngineUnchanged(identity))).toBe("changed");
});

test("a same-size rewrite with a new modification time is a different engine", () => {
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  writeFileSync(engine, "#!/bin/sh\nexit 1\n");
  // Set explicitly: two writes inside one filesystem clock tick can share an mtime.
  const later = new Date(Number(identity.mtimeNs / 1_000_000n) + 60_000);
  utimesSync(engine, later, later);
  expect(identityIssue(() => assertEngineUnchanged(identity))).toBe("changed");
});

test("a same-size rewrite inside one timestamp tick is refused before apply", () => {
  // Within one tick of the filesystem clock (about 15.6 ms on Windows, one
  // jiffy on Linux before multigrain timestamps) a same-size rewrite can keep
  // size, mtime, ctime and file ID, so the metadata check may pass. The fresh
  // digest that runs before every destructive spawn must still refuse it.
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  writeFileSync(engine, "#!/bin/sh\nexit 1\n");
  expect(identityIssue(() => assertEngineContent(identity))).toBe("changed");
});

test("a removed engine fails closed", () => {
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  rmSync(engine);
  expect(identityIssue(() => assertEngineUnchanged(identity))).toBe("changed");
  expect(identityIssue(() => captureEngineIdentity(engine))).toBe("unreadable");
});

test("a directory is not an engine", () => {
  expect(identityIssue(() => inspectEngineFile(root))).toBe("unreadable");
});

function spawnCopy(path: string) {
  // argv0 keeps multi-call coreutils builds dispatching to `sleep`.
  const child =
    process.platform === "win32"
      ? spawn(path, [], { stdio: "ignore" })
      : spawn(path, ["5"], { stdio: "ignore", argv0: "sleep" });
  // Registered at spawn so a fast exit (hostname.exe) is never missed.
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  /** Kill and wait, so the image file is released before cleanup. */
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  return { child, stop };
}

const exe = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

test("the spawned process must still be the verified engine", async () => {
  const linux = process.platform === "linux";
  // Linux proves the process image. Use a native shell copy that prints a
  // post-exec ready byte and then stays alive: output is the synchronization
  // point production uses, so the assertion never samples fork's pre-exec image.
  const engine = join(root, exe("engine"));
  copyFileSync(linux ? realpathSync("/bin/sh") : nativeSample(), engine);
  chmodSync(engine, 0o700);
  const identity = captureEngineIdentity(engine);
  if (!linux) {
    const { child, stop } = spawnCopy(engine);
    try {
      expect(() => assertSpawnedEngine(child.pid!, identity)).not.toThrow();
    } finally {
      await stop();
    }
    return;
  }
  // Block in the shell builtin until the parent closes stdin. An external
  // sleep could outlive the shell and keep its output pipe open.
  const child = spawn(engine, ["-c", "printf ready; read -r done"], {
    argv0: "sh",
    timeout: 3000,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.stdout.once("data", () => resolve());
      child.once("exit", () => reject(new Error("ready fixture exited before output")));
    });
    expect(() => assertSpawnedEngine(child.pid!, identity)).not.toThrow();
  } finally {
    child.stdin.end();
    await closed;
  }
});

test("a swap between verification and spawn is caught right after the spawn", async () => {
  // Every platform: the path re-check after spawn sees that the file the
  // child was started from is not the verified one.
  const engine = join(root, exe("engine"));
  const other = join(root, exe("other"));
  copyFileSync(nativeSample(), engine);
  copyFileSync(nativeSample(), other);
  chmodSync(engine, 0o700);
  chmodSync(other, 0o700);
  const identity = captureEngineIdentity(engine);
  renameSync(other, engine);
  const { child, stop } = spawnCopy(engine);
  try {
    expect(identityIssue(() => assertSpawnedEngine(child.pid!, identity))).toBe("changed");
  } finally {
    await stop();
  }
});

test.skipIf(process.platform === "win32")(
  "posix: a swap while the engine runs is caught after the spawn",
  async () => {
    // Windows refuses to replace a running image, so this case cannot occur there.
    const engine = join(root, "engine");
    const other = join(root, "other");
    copyFileSync(nativeSample(), engine);
    copyFileSync(nativeSample(), other);
    chmodSync(engine, 0o700);
    const identity = captureEngineIdentity(engine);
    const { child, stop } = spawnCopy(engine);
    try {
      renameSync(other, engine);
      expect(identityIssue(() => assertSpawnedEngine(child.pid!, identity))).toBe("changed");
    } finally {
      await stop();
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "linux: a swap reverted around the spawn is caught from the process image",
  async () => {
    const engine = join(root, "engine");
    const impostor = join(root, "impostor");
    copyFileSync(nativeSample(), engine);
    // Same bytes, different file: identical content alone must not pass.
    copyFileSync(nativeSample(), impostor);
    chmodSync(engine, 0o700);
    chmodSync(impostor, 0o700);
    const identity = captureEngineIdentity(engine);
    const { child, stop } = spawnCopy(impostor);
    try {
      expect(identityIssue(() => assertSpawnedEngine(child.pid!, identity))).toBe("changed");
    } finally {
      await stop();
    }
  },
);

test.skipIf(process.platform === "win32")("posix: engines others can replace are refused", () => {
  const shared = join(root, "shared");
  mkdirSync(shared);
  const engine = join(shared, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  chmodSync(engine, 0o700);
  expect(identityIssue(() => inspectEngineFile(engine))).toBeUndefined();

  chmodSync(shared, 0o777);
  expect(identityIssue(() => inspectEngineFile(engine))).toBe("untrusted");
  expect(identityIssue(() => captureEngineIdentity(engine))).toBe("untrusted");

  // Sticky directories (like /tmp) only let others replace their own entries.
  chmodSync(shared, 0o1777);
  expect(identityIssue(() => inspectEngineFile(engine))).toBeUndefined();

  chmodSync(shared, 0o700);
  chmodSync(engine, 0o777);
  expect(identityIssue(() => inspectEngineFile(engine))).toBe("untrusted");
});

test.skipIf(process.platform === "win32")(
  "posix: trust becoming worse after verification fails the re-check",
  () => {
    const shared = join(root, "shared");
    mkdirSync(shared);
    const engine = join(shared, "engine");
    writeFileSync(engine, "#!/bin/sh\nexit 0\n");
    chmodSync(engine, 0o700);
    const identity = captureEngineIdentity(engine);
    chmodSync(shared, 0o777);
    expect(identityIssue(() => assertEngineUnchanged(identity))).toBe("untrusted");
  },
);

describe("posix: engine owners", () => {
  const USER = 1001;
  const OTHER = 1002;
  const enginePath = "/home/user/.local/sweep/sweep-engine";
  /** Every path on the way to the engine is owned by `owner`, except root-owned `/` and `/home`. */
  const tree =
    (owner: number, overrides: Record<string, { uid?: number; mode?: number }> = {}) =>
    (path: string) => {
      const base =
        path === "/" || path === "/home"
          ? { uid: 0, mode: 0o40755 }
          : { uid: owner, mode: path === enginePath ? 0o100755 : 0o40755 };
      return { ...base, ...overrides[path] };
    };
  const asRoot = (sudoUid?: string) => ({ uid: 0, sudoUid });

  test.skipIf(process.platform === "win32")(
    "root accepts an engine owned by the user sudo acts for",
    () => {
      expect(engineTrustIssue(enginePath, asRoot(String(USER)), tree(USER))).toBeNull();
    },
  );

  test.skipIf(process.platform === "win32")(
    "root refuses an engine owned by a user other than SUDO_UID",
    () => {
      expect(engineTrustIssue(enginePath, asRoot(String(OTHER)), tree(USER))).toContain(
        `owned by another user (uid ${USER})`,
      );
      // One foreign directory on the way is enough to refuse.
      expect(
        engineTrustIssue(
          enginePath,
          asRoot(String(USER)),
          tree(USER, { "/home/user/.local": { uid: OTHER } }),
        ),
      ).toContain("/home/user/.local is owned by another user");
    },
  );

  test.skipIf(process.platform === "win32")(
    "root without a usable SUDO_UID refuses a user-owned engine",
    () => {
      for (const sudoUid of [undefined, "", "abc", "-1", "1001x", " 1001", "99999999999"]) {
        expect(engineTrustIssue(enginePath, asRoot(sudoUid), tree(USER))).toContain(
          "owned by another user",
        );
      }
      expect(engineTrustIssue(enginePath, asRoot(), tree(0))).toBeNull();
    },
  );

  test.skipIf(process.platform === "win32")(
    "under sudo, writable files and directories stay refused",
    () => {
      const sudo = asRoot(String(USER));
      expect(
        engineTrustIssue(enginePath, sudo, tree(USER, { [enginePath]: { mode: 0o100777 } })),
      ).toContain("world-writable");
      expect(
        engineTrustIssue(enginePath, sudo, tree(USER, { "/home/user": { mode: 0o40775 } })),
      ).toContain("group-writable");
      expect(
        engineTrustIssue(enginePath, sudo, tree(USER, { "/home/user": { mode: 0o41777 } })),
      ).toBeNull();
    },
  );

  test.skipIf(process.platform === "win32")(
    "group-writable directories are refused even for your own primary group",
    () => {
      // The config rule allows this; the engine rule does not.
      const asUser = { uid: USER };
      expect(
        engineTrustIssue(
          enginePath,
          asUser,
          tree(USER, { "/home/user/.local": { mode: 0o40775 } }),
        ),
      ).toContain("/home/user/.local is group-writable");
      expect(
        engineTrustIssue(enginePath, asUser, tree(USER, { [enginePath]: { mode: 0o100775 } })),
      ).toContain("group-writable");
    },
  );

  test.skipIf(process.platform === "win32")("SUDO_UID means nothing to a non-root user", () => {
    const asUser = { uid: USER, sudoUid: String(OTHER) };
    expect(engineTrustIssue(enginePath, asUser, tree(USER))).toBeNull();
    expect(engineTrustIssue(enginePath, asUser, tree(0))).toBeNull();
    expect(engineTrustIssue(enginePath, asUser, tree(OTHER))).toContain("owned by another user");
  });
});

test.skipIf(process.platform === "win32")("an untrusted-engine refusal says how to proceed", () => {
  const shared = join(root, "shared");
  mkdirSync(shared);
  const engine = join(shared, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  chmodSync(shared, 0o777);
  try {
    inspectEngineFile(engine);
    throw new Error("expected a refusal");
  } catch (error) {
    expect((error as Error).message).toContain("Use --engine js, or reinstall the engine");
    expect((error as Error).message).not.toMatch(/disable|skip|--no-/i);
  }
});

test.skipIf(process.platform === "win32")(
  "posix: a group-writable engine directory is refused on disk",
  () => {
    const shared = join(root, "group");
    mkdirSync(shared);
    const engine = join(shared, "engine");
    writeFileSync(engine, "#!/bin/sh\nexit 0\n");
    chmodSync(engine, 0o700);
    // Owned by you and your primary group: still refused for the engine.
    chmodSync(shared, 0o770);
    expect(identityIssue(() => inspectEngineFile(engine))).toBe("untrusted");
    chmodSync(shared, 0o700);
  },
);

test("a script at the engine path needs the development opt-in", () => {
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  chmodSync(engine, 0o700);
  delete process.env.SWEEP_ALLOW_SCRIPT_ENGINE;
  expect(identityIssue(() => captureEngineIdentity(engine))).toBe("untrusted");
  try {
    captureEngineIdentity(engine);
  } catch (error) {
    expect((error as Error).message).toContain("is a script, not a native engine");
  }
  for (const value of ["0", "true", ""]) {
    process.env.SWEEP_ALLOW_SCRIPT_ENGINE = value;
    expect(identityIssue(() => captureEngineIdentity(engine))).toBe("untrusted");
  }
  process.env.SWEEP_ALLOW_SCRIPT_ENGINE = "1";
  expect(captureEngineIdentity(engine).nativeImage).toBe(false);
  // A native engine never needs it.
  delete process.env.SWEEP_ALLOW_SCRIPT_ENGINE;
  expect(captureEngineIdentity(nativeSample()).nativeImage).toBe(true);
});

test("the pre-apply content check re-reads the bytes instead of trusting metadata", () => {
  const engine = join(root, "engine");
  writeFileSync(engine, "#!/bin/sh\nexit 0\n");
  const identity = captureEngineIdentity(engine);
  expect(() => assertEngineContent(identity)).not.toThrow();
  // Same metadata, different bytes: what a write on a filesystem with coarse
  // timestamps can look like. Only the fresh digest can tell.
  const forged = { ...identity, sha256: "0".repeat(64) };
  expect(identityIssue(() => assertEngineContent(forged))).toBe("changed");
  // And a metadata change (here, the size) is caught before any read.
  writeFileSync(engine, "#!/bin/sh\nexit 10\n");
  expect(identityIssue(() => assertEngineContent(identity))).toBe("changed");
});
