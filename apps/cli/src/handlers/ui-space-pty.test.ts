import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..", "..");
const BIN = join(ROOT, "apps", "cli", "src", "bin.ts");
const SCRIPT = "/usr/bin/script";
const linuxPty = process.platform === "linux" && Bun.which("script") !== null;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function stripAnsi(value: string): string {
  const esc = "\u001b";
  const bel = "\u0007";
  return value
    .replaceAll(new RegExp(`${esc}\\][^${bel}]*(?:${bel}|${esc}\\\\)`, "g"), "")
    .replaceAll(new RegExp(`${esc}\\[[0-?]*[ -/]*[@-~]`, "g"), "")
    .replaceAll(new RegExp(`${esc}[PQ][^${esc}]*${esc}\\\\`, "g"), "")
    .replaceAll(new RegExp(`${esc}[()][A-Za-z0-9]`, "g"), "")
    .replaceAll("\r", "");
}

function makeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "sweep-space-pty-"));
  for (const dir of ["node_modules", "Documents", ".cache", "Downloads"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, "node_modules", "artifact.bin"), Buffer.alloc(32 * 1024));
  writeFileSync(join(root, "Documents", "notes.bin"), Buffer.alloc(16 * 1024));
  writeFileSync(join(root, ".cache", "cache.bin"), Buffer.alloc(8 * 1024));
  return root;
}

function runSpacePty(options: {
  width: number;
  height: number;
  mode: "truecolor" | "ansi16-light" | "no-color";
  args?: string[];
  cwd?: string;
  homeDir?: string;
}): { output: string; plain: string; status: number | null } {
  const fixture = makeFixture();
  const scratch = join(fixture, "state");
  mkdirSync(scratch, { recursive: true });
  const envParts = [
    `TMPDIR=${shellQuote(scratch)}`,
    `HOME=${shellQuote(options.homeDir ?? fixture)}`,
    `SWEEP_CONFIG_DIR=${shellQuote(join(scratch, "config"))}`,
    `SWEEP_CACHE_DIR=${shellQuote(join(scratch, "cache"))}`,
    `XDG_CONFIG_HOME=${shellQuote(join(scratch, "xdg-config"))}`,
    `XDG_CACHE_HOME=${shellQuote(join(scratch, "xdg-cache"))}`,
    `XDG_DATA_HOME=${shellQuote(join(scratch, "xdg-data"))}`,
    `XDG_STATE_HOME=${shellQuote(join(scratch, "xdg-state"))}`,
  ];
  if (options.mode === "no-color") envParts.push("NO_COLOR=1");
  if (options.mode === "truecolor") envParts.push("COLORTERM=truecolor", "TERM=xterm-256color");
  else envParts.push("COLORTERM=", "TERM=xterm");
  const theme = options.mode === "ansi16-light" ? "light" : "dark";
  const args = options.args ?? ["--view", "space", fixture];
  const command = [
    `stty cols ${options.width} rows ${options.height}`,
    `cd ${shellQuote(options.cwd ?? ROOT)}`,
    // The parent runner may force ANSI or disable color for captured output.
    `env -u NO_COLOR -u FORCE_COLOR ${envParts.join(" ")} bun ${shellQuote(BIN)} ui ${args.map(shellQuote).join(" ")} --theme ${theme}`,
  ].join("; ");
  const pipeline = `( sleep 1; printf 'cxdsa'; sleep 0.1; printf q ) | ${SCRIPT} -qefc ${shellQuote(command)} /dev/null`;
  try {
    const result = spawnSync("bash", ["-c", pipeline], {
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    return { output, plain: stripAnsi(output), status: result.status };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

describe.skipIf(!linuxPty)("sweep ui --view space PTY", () => {
  for (const mode of ["truecolor", "ansi16-light", "no-color"] as const) {
    for (const [width, height] of [
      [80, 24],
      [100, 28],
      [120, 30],
    ] as const) {
      test(`renders the eleven-category read-only view at ${width}x${height} in ${mode}`, () => {
        const run = runSpacePty({ width, height, mode });
        for (const label of [
          "Apps",
          "Developer",
          "Photos",
          "Videos",
          "Music",
          "Documents",
          "Downloads",
          "System data",
          "Caches",
          "Trash",
          "Other",
        ]) {
          expect(run.plain).toContain(label);
        }
        expect(run.plain).toContain("read-only");
        expect(run.plain).not.toContain("review queue");
        expect(run.plain).not.toContain("Confirm");
        if (mode === "truecolor") expect(run.output).toContain("\x1b[38;2");
        if (mode === "ansi16-light") expect(run.output).not.toContain("\x1b[38;2");
        if (mode === "no-color") expect(run.output).not.toContain("\x1b[38;2");
      }, 10000);
    }
  }

  test.each([
    [64, 20],
    [48, 16],
  ])(
    "renders the narrow fallback at %sx%s",
    (width, height) => {
      const run = runSpacePty({ width, height, mode: "no-color" });
      for (const label of ["Apps", "Developer", "Documents", "System data", "Trash", "Other"]) {
        expect(run.plain).toContain(label);
      }
      expect(run.plain).not.toContain("Confirm");
    },
    10000,
  );

  test("a home working directory routes to SpaceView when no explicit view is passed", () => {
    const home = makeFixture();
    try {
      const run = runSpacePty({
        width: 80,
        height: 24,
        mode: "no-color",
        args: [],
        cwd: home,
        homeDir: home,
      });
      expect(run.plain).toContain("System data");
      expect(run.plain).toContain("read-only");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 10000);
});
