import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "sweep-space-cli-"));
  mkdirSync(join(root, "project", "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(root, "Downloads"), { recursive: true });
  writeFileSync(join(root, "project", "node_modules", "pkg", "index.js"), "console.log(1)\n");
  writeFileSync(join(root, "Downloads", "installer.zip"), "zip");
  return root;
}

async function runCli(args: string[], cwd = process.cwd(), extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, import.meta.dir + "/../bin.ts", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...extraEnv, NO_COLOR: "1" },
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("sweep space CLI", () => {
  test.skipIf(process.platform !== "linux")(
    "emits a read-only JSON report with exactly eleven info-only categories",
    async () => {
      const root = makeFixture();
      try {
        const result = await runCli(["space", root, "--json"]);
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        const report = JSON.parse(result.stdout);
        expect(report).toMatchObject({
          protocolVersion: "1",
          reportVersion: "1",
          readOnly: true,
          engine: "js",
          cached: false,
          actions: [],
        });
        expect(report.categories).toHaveLength(11);
        expect(new Set(report.categories.map((item: { id: string }) => item.id)).size).toBe(11);
        expect(
          report.categories.every(
            (item: { actionability: string }) => item.actionability === "info_only",
          ),
        ).toBe(true);
        expect(result.stdout).not.toContain("selectedCandidateIds");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "prints the calm read-only storage card in human mode",
    async () => {
      const root = makeFixture();
      try {
        const result = await runCli(["space", root]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("where your space goes");
        expect(result.stdout).toContain("Developer");
        expect(result.stdout).toContain("Downloads");
        expect(result.stdout).toContain("report only, nothing is queued or removed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("refuses deletion and cleanup-selection authority flags", async () => {
    const root = makeFixture();
    try {
      for (const args of [
        ["--yes", "space", root],
        ["space", root, "--trash"],
        ["space", root, "--force-large"],
        ["space", root, "--allow-dangerous"],
        ["space", root, "--pattern", "dist"],
      ]) {
        const result = await runCli(args);
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("sweep space");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux")(
    "--redact closes paths in JSON and human output",
    async () => {
      const root = makeFixture();
      try {
        const json = await runCli(["space", root, "--json", "--redact", "--no-cache"]);
        expect(json.exitCode).toBe(0);
        const report = JSON.parse(json.stdout);
        expect(report.redacted).toBe(true);
        expect(report.targetDir).toBe("<target>");
        expect(report.volume?.mountPoint).toBe("<volume-1>");
        expect(json.stdout).not.toContain(root);
        expect(json.stdout).not.toContain(process.env.HOME ?? "definitely-not-home");

        const human = await runCli(["space", root, "--redact", "--no-cache"]);
        expect(human.exitCode).toBe(0);
        expect(human.stdout).toContain("<target>");
        expect(human.stdout).not.toContain(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "linux")("fails closed on unqualified platforms", async () => {
    const root = makeFixture();
    try {
      const result = await runCli(["space", root, "--json", "--no-cache"]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("available only on Linux");
      expect(result.stderr).toContain("qualified native space engine");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--redact keeps target paths out of failure diagnostics", async () => {
    const missing = join(tmpdir(), `sweep-space-secret-${process.pid}-missing`);
    const result = await runCli(["space", missing, "--redact", "--json", "--no-cache"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain(missing);
    expect(result.stderr).toContain("diagnostic details are redacted");
  });

  test.skipIf(process.platform !== "linux")(
    "--json-stream emits redacted NDJSON lifecycle events",
    async () => {
      const root = makeFixture();
      try {
        const result = await runCli(["space", root, "--json-stream", "--redact", "--no-cache"]);
        expect(result.exitCode).toBe(0);
        const events = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(events[0]).toMatchObject({
          type: "space_started",
          targetDir: "<target>",
          redacted: true,
        });
        expect(events.at(-1)?.type).toBe("space_completed");
        expect(events.at(-1)?.report.redacted).toBe(true);
        expect(events.at(-1)?.report.targetDir).toBe("<target>");
        expect(result.stdout).not.toContain(root);
        for (const event of events) {
          if (event.type === "space_progress") expect(event.currentDir).toBeUndefined();
        }

        const conflict = await runCli(["space", root, "--json", "--json-stream"]);
        expect(conflict.exitCode).toBe(2);
        expect(conflict.stderr).toContain("Choose one");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "writes only an aggregate path-free cache and --no-cache suppresses it",
    async () => {
      const root = makeFixture();
      const cacheDir = mkdtempSync(join(tmpdir(), "sweep-space-cache-"));
      try {
        const result = await runCli(["space", root, "--json"], process.cwd(), {
          SWEEP_CONFIG_DIR: cacheDir,
        });
        expect(result.exitCode).toBe(0);
        const cachePath = join(cacheDir, "space-cache.json");
        expect(existsSync(cachePath)).toBe(true);
        const raw = readFileSync(cachePath, "utf8");
        const snapshot = JSON.parse(raw);
        expect(snapshot.cacheVersion).toBe("1");
        expect(snapshot.key).toMatch(/^[0-9a-f]{64}$/);
        expect(snapshot.categories).toHaveLength(11);
        expect(raw).not.toContain(root);
        expect(raw).not.toContain("targetDir");
        expect(raw).not.toContain("mountPoint");
        expect(raw).not.toContain("project");

        rmSync(cachePath, { force: true });
        const skipped = await runCli(["space", root, "--json", "--no-cache"], process.cwd(), {
          SWEEP_CONFIG_DIR: cacheDir,
        });
        expect(skipped.exitCode).toBe(0);
        expect(existsSync(cachePath)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(cacheDir, { recursive: true, force: true });
      }
    },
  );

  test("schema export includes the versioned SpaceReport artifact", async () => {
    const result = await runCli(["schema"]);
    expect(result.exitCode).toBe(0);
    const document = JSON.parse(result.stdout);
    expect(document.schemas.spaceReport.title).toBe("SpaceReport");
    expect(document.schemas.spaceReport.properties.readOnly.const).toBe(true);
    expect(document.schemas.spaceReport.properties.actions.maxItems).toBe(0);
    expect(document.schemas.spaceEvent.title).toBe("SpaceEvent");
    expect(document.schemas.spaceCache.title).toBe("SpaceCacheSnapshot");
  });

  test.skipIf(process.platform !== "linux")(
    "never touches the apply engine or saved-plan apply path",
    async () => {
      const source = readFileSync(new URL("./space.ts", import.meta.url), "utf8");
      expect(source).not.toMatch(/applyPlan|apply-plan|handleApply|runApply|applyPlanWithBackend/);

      const root = makeFixture();
      const probeDir = mkdtempSync(join(tmpdir(), "sweep-space-engine-probe-"));
      const marker = join(probeDir, "engine-touched");
      const engine = join(probeDir, "sweep-engine");
      writeFileSync(engine, `#!/bin/sh\necho touched > ${JSON.stringify(marker)}\n`);
      chmodSync(engine, 0o755);
      try {
        const result = await runCli(
          ["space", root, "--engine", "js", "--json", "--no-cache"],
          process.cwd(),
          {
            SWEEP_ENGINE_PATH: engine,
          },
        );
        expect(result.exitCode).toBe(0);
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(probeDir, { recursive: true, force: true });
      }
    },
  );
});
