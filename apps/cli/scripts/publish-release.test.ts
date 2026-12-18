import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alreadyPublished,
  collectPublishTargets,
  ensureScopedTagAtPublishedCommit,
  readNpmPackageRecord,
  resolveScopedTagTarget,
  runPublishRelease,
  waitForNpmVisibility,
} from "../../../scripts/publish-release.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function createTempRepoWithMockNpm(npmScript: string): {
  root: string;
  worktree: string;
  env: NodeJS.ProcessEnv;
  writeVersionCommit: (version: string, message: string) => string;
} {
  const root = mkdtempSync(join(tmpdir(), "sweep-publish-release-"));
  const bareRemote = join(root, "remote.git");
  const worktree = join(root, "work");
  const binDir = join(root, "bin");
  mkdirSync(bareRemote, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  git(bareRemote, ["init", "--bare", "--initial-branch=main"]);
  git(worktree, ["init", "--initial-branch=main"]);
  git(worktree, ["remote", "add", "origin", bareRemote]);
  mkdirSync(join(worktree, "apps/cli"), { recursive: true });

  const npmPath = join(binDir, "npm");
  writeFileSync(npmPath, `#!/bin/sh\n${npmScript}\n`);
  chmodSync(npmPath, 0o755);

  const writeVersionCommit = (version: string, message: string): string => {
    writeFileSync(
      join(worktree, "apps/cli/package.json"),
      `${JSON.stringify({ name: "@kitsunekode/sweep", version }, null, 2)}\n`,
    );
    git(worktree, ["add", "."]);
    git(worktree, ["commit", "-m", message]);
    return git(worktree, ["rev-parse", "HEAD"]);
  };

  return {
    root,
    worktree,
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    },
    writeVersionCommit,
  };
}

describe("publish-release scoped tag identity", () => {
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);

  test("refuses legacy npm versions with no gitHead and prints manual recovery path", () => {
    const res = resolveScopedTagTarget({
      version: "0.5.2",
      gitTag: "@kitsunekode/sweep@0.5.2",
      npmRecord: { status: "found", version: "0.5.2", gitHead: null },
      existingScopedTagSha: null,
      npmGitHeadOnMain: false,
      npmGitHeadPackageVersion: null,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toContain("no gitHead metadata");
      expect(res.reason).toContain("Manual path");
    }
  });

  test("refuses conflicting existing scoped tag or off-main npm gitHead", () => {
    const offMain = resolveScopedTagTarget({
      version: "0.5.4",
      gitTag: "@kitsunekode/sweep@0.5.4",
      npmRecord: { status: "found", version: "0.5.4", gitHead: SHA_A },
      existingScopedTagSha: null,
      npmGitHeadOnMain: false,
      npmGitHeadPackageVersion: "0.5.4",
    });
    expect(offMain.ok).toBe(false);
    if (!offMain.ok) expect(offMain.reason).toContain("ancestor of canonical main");

    const conflict = resolveScopedTagTarget({
      version: "0.5.4",
      gitTag: "@kitsunekode/sweep@0.5.4",
      npmRecord: { status: "found", version: "0.5.4", gitHead: SHA_A },
      existingScopedTagSha: SHA_B,
      npmGitHeadOnMain: true,
      npmGitHeadPackageVersion: "0.5.4",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.reason).toContain("disagrees");
  });

  test.skipIf(process.platform === "win32")(
    "temp git repo with mocked npm: retry creates missing scoped tag at npm gitHead (never HEAD), and refuses legacy/off-main commits",
    () => {
      const repo = createTempRepoWithMockNpm(
        'printf \'{"version":"0.5.4","gitHead":"%s"}\' "$MOCK_NPM_GIT_HEAD"',
      );
      try {
        const publishedSha = repo.writeVersionCommit("0.5.4", "chore: version 0.5.4");
        // Advance main past the published commit to simulate a retry checkout.
        writeFileSync(join(repo.worktree, "README.md"), "# retry checkout ahead of release\n");
        git(repo.worktree, ["add", "README.md"]);
        git(repo.worktree, ["commit", "-m", "docs: later commit on main"]);
        const retryHeadSha = git(repo.worktree, ["rev-parse", "HEAD"]);
        expect(retryHeadSha).not.toBe(publishedSha);
        git(repo.worktree, ["push", "origin", "main"]);

        // Mock npm returns publishedSha as gitHead.
        const env = { ...repo.env, MOCK_NPM_GIT_HEAD: publishedSha };
        expect(readNpmPackageRecord("@kitsunekode/sweep", "0.5.4", env)).toEqual({
          status: "found",
          version: "0.5.4",
          gitHead: publishedSha,
        });

        // Missing scoped tag must be created at publishedSha, NOT at retryHeadSha.
        const created = ensureScopedTagAtPublishedCommit({
          repoRoot: repo.worktree,
          version: "0.5.4",
          gitTag: "@kitsunekode/sweep@0.5.4",
          mainRef: "origin/main",
          env,
        });
        expect(created).toEqual({ action: "create", targetCommit: publishedSha });
        const taggedSha = git(repo.worktree, [
          "rev-parse",
          "refs/tags/@kitsunekode/sweep@0.5.4^{commit}",
        ]);
        expect(taggedSha).toBe(publishedSha);
        expect(taggedSha).not.toBe(retryHeadSha);

        // Second call is an idempotent noop.
        const noop = ensureScopedTagAtPublishedCommit({
          repoRoot: repo.worktree,
          version: "0.5.4",
          gitTag: "@kitsunekode/sweep@0.5.4",
          mainRef: "origin/main",
          env,
        });
        expect(noop).toEqual({ action: "noop", targetCommit: publishedSha });

        // Off-main gitHead is refused even if it carries the right package version.
        git(repo.worktree, ["checkout", "-b", "side-branch", publishedSha]);
        writeFileSync(join(repo.worktree, "SIDE.md"), "off-main\n");
        git(repo.worktree, ["add", "SIDE.md"]);
        git(repo.worktree, ["commit", "-m", "chore: side commit"]);
        const sideSha = git(repo.worktree, ["rev-parse", "HEAD"]);
        git(repo.worktree, ["tag", "-d", "@kitsunekode/sweep@0.5.4"]);
        expect(() =>
          ensureScopedTagAtPublishedCommit({
            repoRoot: repo.worktree,
            version: "0.5.4",
            gitTag: "@kitsunekode/sweep@0.5.4",
            mainRef: "origin/main",
            env: { ...repo.env, MOCK_NPM_GIT_HEAD: sideSha },
          }),
        ).toThrow(/ancestor of canonical main/);

        // Legacy release with no gitHead (bare version string like 0.5.2) is refused with manual path.
        expect(() =>
          ensureScopedTagAtPublishedCommit({
            repoRoot: repo.worktree,
            version: "0.5.2",
            gitTag: "@kitsunekode/sweep@0.5.2",
            mainRef: "origin/main",
            readNpm: () => ({ status: "found", version: "0.5.2", gitHead: null }),
          }),
        ).toThrow(/Manual path/);
      } finally {
        rmSync(repo.root, { recursive: true, force: true });
      }
    },
  );
});

describe("publish-release no-op gate vs strict CI requirement", () => {
  const SHA_PUBLISHED = "c".repeat(40);

  test("exits cleanly with nothing to publish and skips CI when all workspace packages are already published", async () => {
    const logs: string[] = [];
    let ciCalled = false;
    let publishCalled = false;
    let tagChecked = false;

    const outcome = await runPublishRelease({
      repoRoot: process.cwd(),
      skipNative: false,
      requiresNative: true,
      version: "0.5.4",
      isAlreadyPublished: () => true,
      requireCi: async () => {
        ciCalled = true;
        throw new Error("CI failed for the publication commit; refusing publication");
      },
      ensureScopedTag: ({ gitTag, version }) => {
        tagChecked = true;
        expect(gitTag).toBe("@kitsunekode/sweep@0.5.4");
        expect(version).toBe("0.5.4");
        return { action: "noop", targetCommit: SHA_PUBLISHED };
      },
      executePublish: async () => {
        publishCalled = true;
      },
      log: (msg) => logs.push(msg),
    });

    expect(outcome).toEqual({
      status: "noop",
      unpublished: [],
      tagAction: "noop",
      targetCommit: SHA_PUBLISHED,
    });
    expect(ciCalled).toBe(false);
    expect(publishCalled).toBe(false);
    expect(tagChecked).toBe(true);
    expect(logs.join("\n")).toContain("nothing to publish");
  });

  test("no-op path still creates missing scoped tag only under existing gitHead rules and refuses invalid gitHead", async () => {
    const logsAtPublished: string[] = [];
    let ciCalled = false;

    const createdAtHead = await runPublishRelease({
      repoRoot: process.cwd(),
      skipNative: false,
      requiresNative: true,
      version: "0.5.4",
      headSha: SHA_PUBLISHED,
      isAlreadyPublished: () => true,
      requireCi: async () => {
        ciCalled = true;
      },
      ensureScopedTag: () => ({ action: "create", targetCommit: SHA_PUBLISHED }),
      executePublish: async () => {
        throw new Error("should not publish");
      },
      log: (msg) => logsAtPublished.push(msg),
    });

    expect(ciCalled).toBe(false);
    expect(createdAtHead.status).toBe("noop");
    if (createdAtHead.status === "noop") {
      expect(createdAtHead.tagAction).toBe("create");
    }
    expect(logsAtPublished.join("\n")).toContain("New tag:  @kitsunekode/sweep@0.5.4");
    expect(logsAtPublished.join("\n")).toContain("nothing to publish");

    // When main moved past the published commit, creating the missing historical tag must
    // NOT emit Changesets' `New tag:` line (which would trip reconcile-release.ts).
    const logsAhead: string[] = [];
    const createdOffHead = await runPublishRelease({
      repoRoot: process.cwd(),
      skipNative: false,
      requiresNative: true,
      version: "0.5.4",
      headSha: "d".repeat(40),
      isAlreadyPublished: () => true,
      requireCi: async () => {
        ciCalled = true;
      },
      ensureScopedTag: () => ({ action: "create", targetCommit: SHA_PUBLISHED }),
      executePublish: async () => {
        throw new Error("should not publish");
      },
      log: (msg) => logsAhead.push(msg),
    });

    expect(createdOffHead.status).toBe("noop");
    expect(logsAhead.join("\n")).not.toContain("New tag:");
    expect(logsAhead.join("\n")).toContain("Recovered missing tag @kitsunekode/sweep@0.5.4");
    expect(logsAhead.join("\n")).toContain("nothing to publish");

    // Tag integrity failure (e.g. legacy missing gitHead) must still fail on no-op.
    await expect(
      runPublishRelease({
        repoRoot: process.cwd(),
        skipNative: false,
        requiresNative: true,
        version: "0.5.2",
        isAlreadyPublished: () => true,
        requireCi: async () => {
          ciCalled = true;
        },
        ensureScopedTag: () => {
          throw new Error("no gitHead metadata");
        },
        log: () => {},
      }),
    ).rejects.toThrow(/no gitHead metadata/);
    expect(ciCalled).toBe(false);
  });

  test("requires strict CI before publishing whenever any package is unpublished (cancelled/failed CI still refuses)", async () => {
    let ciCalled = false;
    let publishCalled = false;

    const targets = collectPublishTargets({
      repoRoot: process.cwd(),
      skipNative: false,
      requiresNative: true,
    });
    expect(targets).toContain("@kitsunekode/sweep");
    expect(targets).toContain("@kitsunekode/sweep-engine-linux-64-musl");

    await expect(
      runPublishRelease({
        repoRoot: process.cwd(),
        skipNative: false,
        requiresNative: true,
        version: "0.5.4",
        isAlreadyPublished: (name) => name !== "@kitsunekode/sweep-engine-linux-64-musl",
        requireCi: async () => {
          ciCalled = true;
          throw new Error("CI failed for the publication commit; refusing publication");
        },
        executePublish: async () => {
          publishCalled = true;
        },
        log: () => {},
      }),
    ).rejects.toThrow(/CI failed for the publication commit; refusing publication/);

    expect(ciCalled).toBe(true);
    expect(publishCalled).toBe(false);
  });

  test("proceeds to publish after CI passes when packages are unpublished", async () => {
    const order: string[] = [];

    const outcome = await runPublishRelease({
      repoRoot: process.cwd(),
      skipNative: false,
      requiresNative: true,
      version: "0.5.4",
      isAlreadyPublished: (name) => name !== "@kitsunekode/sweep",
      requireCi: async () => {
        order.push("ci");
      },
      executePublish: async () => {
        order.push("publish");
      },
      log: () => {},
    });

    expect(order).toEqual(["ci", "publish"]);
    expect(outcome).toEqual({
      status: "published",
      unpublished: ["@kitsunekode/sweep"],
    });
  });

  test.skipIf(process.platform === "win32")(
    "alreadyPublished distinguishes E404 from registry errors and malformed npm view JSON",
    () => {
      const repo404 = createTempRepoWithMockNpm(
        'echo "npm error code E404" >&2\necho "npm error 404 Not Found" >&2\nexit 1',
      );
      try {
        expect(alreadyPublished("@kitsunekode/sweep", "0.5.4", repo404.env)).toBe(false);
        expect(readNpmPackageRecord("@kitsunekode/sweep", "0.5.4", repo404.env)).toEqual({
          status: "not_found",
        });
      } finally {
        rmSync(repo404.root, { recursive: true, force: true });
      }

      const repo500 = createTempRepoWithMockNpm(
        'echo "npm error code E500" >&2\necho "npm error 500 Internal Server Error" >&2\nexit 1',
      );
      try {
        expect(() => alreadyPublished("@kitsunekode/sweep", "0.5.4", repo500.env)).toThrow(/E500/);
        expect(readNpmPackageRecord("@kitsunekode/sweep", "0.5.4", repo500.env).status).toBe(
          "error",
        );
      } finally {
        rmSync(repo500.root, { recursive: true, force: true });
      }

      const repoMalformed = createTempRepoWithMockNpm('printf "not valid json"');
      try {
        expect(readNpmPackageRecord("@kitsunekode/sweep", "0.5.4", repoMalformed.env).status).toBe(
          "error",
        );
      } finally {
        rmSync(repoMalformed.root, { recursive: true, force: true });
      }
    },
  );
});

describe("npm read-after-publish propagation", () => {
  test("survives a slow replica with bounded backoff", async () => {
    let now = 0;
    const delays: number[] = [];
    await waitForNpmVisibility(
      () => (now < 180_000 ? "still missing" : null),
      () => now,
      async (ms) => {
        delays.push(ms);
        now += ms;
      },
    );
    expect(delays.slice(0, 4)).toEqual([5000, 10000, 20000, 30000]);
    expect(Math.max(...delays)).toBe(30_000);
    expect(now).toBeGreaterThanOrEqual(180_000);
  });
  test("a missing package still blocks promotion at the deadline", async () => {
    let now = 0;
    await expect(
      waitForNpmVisibility(
        () => "missing engine",
        () => now,
        async (ms) => {
          now += ms;
        },
      ),
    ).rejects.toThrow("missing engine");
    expect(now).toBe(600_000);
  });
  test("registry errors and mismatches never enter the retry loop", async () => {
    let calls = 0;
    await expect(
      waitForNpmVisibility(() => {
        calls++;
        throw new Error("wrong gitHead");
      }),
    ).rejects.toThrow("wrong gitHead");
    expect(calls).toBe(1);
  });
});
