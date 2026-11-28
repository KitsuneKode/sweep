import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasPendingChangesets } from "./pending-changesets.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const CHANGESET_BIN = join(REPO_ROOT, "node_modules", "@changesets", "cli", "bin.js");

function fixtureRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "sweep-pending-changesets-"));
  mkdirSync(join(dir, ".changeset"), { recursive: true });
  return dir;
}

function writeChangeset(root: string, name: string): void {
  writeFileSync(
    join(root, ".changeset", name),
    `---\n"fixture": patch\n---\n\nFixture release note.\n`,
  );
}

function runChangeset(root: string, args: string[]): void {
  const result = spawnSync(process.execPath, [CHANGESET_BIN, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
  });
  expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0);
}

test("pre-exit rc state stays pending for the stable version PR gate", () => {
  const root = fixtureRoot();
  mkdirSync(join(root, "node_modules"), { recursive: true });
  symlinkSync(
    join(REPO_ROOT, "node_modules", "@changesets"),
    join(root, "node_modules", "@changesets"),
    process.platform === "win32" ? "junction" : "dir",
  );
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", version: "0.5.3", private: true, type: "module" }, null, 2)}\n`,
  );
  writeFileSync(
    join(root, ".changeset", "config.json"),
    `${JSON.stringify(
      {
        changelog: false,
        commit: false,
        fixed: [],
        linked: [],
        access: "public",
        baseBranch: "main",
        updateInternalDependencies: "patch",
        ignore: [],
        privatePackages: { version: true, tag: true },
      },
      null,
      2,
    )}\n`,
  );
  writeChangeset(root, "stable-note.md");
  expect(hasPendingChangesets(root)).toBe(true);

  runChangeset(root, ["pre", "enter", "rc"]);
  runChangeset(root, ["version"]);

  const packageAfterRc = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
  };
  expect(packageAfterRc.version).toBe("0.5.4-rc.0");
  expect(JSON.parse(readFileSync(join(root, ".changeset", "pre.json"), "utf8"))).toMatchObject({
    mode: "pre",
    tag: "rc",
  });
  expect(readdirSync(join(root, ".changeset", "pre"))).toContain("stable-note.md");
  expect(hasPendingChangesets(root)).toBe(false);

  runChangeset(root, ["pre", "exit"]);
  expect(JSON.parse(readFileSync(join(root, ".changeset", "pre.json"), "utf8"))).toMatchObject({
    mode: "exit",
    tag: "rc",
  });
  // This is the release-workflow gate that opens the stable version PR.
  expect(hasPendingChangesets(root)).toBe(true);

  runChangeset(root, ["version"]);
  const packageAfterStable = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    version: string;
  };
  expect(packageAfterStable.version).toBe("0.5.4");
  expect(existsSync(join(root, ".changeset", "pre.json"))).toBe(false);
  expect(hasPendingChangesets(root)).toBe(false);
});

test("legacy consumed ids and orphaned pre directories have correct pending state", () => {
  const root = fixtureRoot();
  writeChangeset(root, "applied-fix.md");
  writeFileSync(
    join(root, ".changeset", "pre.json"),
    JSON.stringify({ mode: "pre", tag: "rc", changesets: ["applied-fix"] }),
  );
  expect(hasPendingChangesets(root)).toBe(false);

  writeChangeset(root, "new-fix.md");
  expect(hasPendingChangesets(root)).toBe(true);

  const orphaned = fixtureRoot();
  mkdirSync(join(orphaned, ".changeset", "pre"), { recursive: true });
  writeFileSync(join(orphaned, ".changeset", "pre", "stable-note.md"), "note\n");
  expect(hasPendingChangesets(orphaned)).toBe(true);
});
