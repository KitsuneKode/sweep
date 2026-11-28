/**
 * Drift check between the published `config.schema.json` and the parser.
 *
 * Every sample goes through both the JSON Schema (via Ajv, as an editor
 * would) and `validateProjectConfigFile` (what `sweep doctor` runs). The two
 * verdicts must agree, so a field added to the parser without the schema -
 * or a schema constraint the parser does not enforce - fails here.
 *
 * Pattern safety (`assertSafePattern`) and the merged 512-entry cap across
 * config layers are runtime checks the schema cannot express; samples stay
 * clear of them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import { CONFIG_FIELDS, CONFIG_SCHEMA, CONFIG_SCHEMA_URL } from "@kitsunekode/sweep-protocol";
import {
  loadConfig,
  setProjectConfigStopDirForTest,
  validateProjectConfigFile,
  writeProjectSweeprc,
} from "./config.js";

let tmpDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "sweep-config-schema-test-"));
  previousConfigDir = process.env.SWEEP_CONFIG_DIR;
  process.env.SWEEP_CONFIG_DIR = join(tmpDir, ".global-config");
  setProjectConfigStopDirForTest(tmpDir);
});

afterEach(() => {
  setProjectConfigStopDirForTest(undefined);
  if (previousConfigDir === undefined) delete process.env.SWEEP_CONFIG_DIR;
  else process.env.SWEEP_CONFIG_DIR = previousConfigDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

const validateAgainstSchema = new Ajv2020({ strict: true, allErrors: true }).compile(CONFIG_SCHEMA);

function writeProject(name: string, config: unknown): string {
  const project = join(tmpDir, name);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, ".sweeprc"), JSON.stringify(config));
  return project;
}

type Sample = [label: string, config: Record<string, unknown>];

const VALID: Sample[] = [
  ["empty object", {}],
  ["$schema URL", { $schema: CONFIG_SCHEMA_URL }],
  [
    "relative $schema path",
    { $schema: "./node_modules/@kitsunekode/sweep/dist/config.schema.json" },
  ],
  [
    "every field set",
    {
      $schema: CONFIG_SCHEMA_URL,
      patterns: ["dist", "*.bak"],
      disabledPatterns: [".turbo"],
      ignore: ["packages/vendor", "*.cache"],
      maxSizeGB: 2.5,
      depth: 4,
    },
  ],
  ["empty arrays", { patterns: [], disabledPatterns: [], ignore: [] }],
  ["null byte ceiling", { maxSizeGB: null }],
  ["zero byte ceiling", { maxSizeGB: 0 }],
  ["unlimited depth", { depth: -1 }],
  ["zero depth", { depth: 0 }],
];

const INVALID: Sample[] = [
  ["unknown field", { extraField: true }],
  ["$schema with wrong case", { $Schema: CONFIG_SCHEMA_URL }],
  ["non-string $schema", { $schema: 1 }],
  ["null $schema", { $schema: null }],
  ["negative byte ceiling", { maxSizeGB: -1 }],
  ["string byte ceiling", { maxSizeGB: "5" }],
  ["depth below -1", { depth: -2 }],
  ["fractional depth", { depth: 1.5 }],
  ["string depth", { depth: "3" }],
  ["null depth", { depth: null }],
  ["too many patterns", { patterns: Array.from({ length: 513 }, (_, i) => `p${i}`) }],
];
for (const field of ["patterns", "disabledPatterns", "ignore"]) {
  INVALID.push([`${field} as a string`, { [field]: "dist" }]);
  INVALID.push([`${field} holding a number`, { [field]: [1] }]);
}

describe("config.schema.json agrees with the parser", () => {
  test.each(VALID)("accepts %s", (_label, config) => {
    expect(validateAgainstSchema(config)).toBe(true);
    const project = writeProject("p", config);
    const verdict = validateProjectConfigFile(join(project, ".sweeprc"), project);
    expect(verdict).toEqual({ ok: true, path: join(project, ".sweeprc") });
    expect(() => loadConfig(project)).not.toThrow();
  });

  test.each(INVALID)("rejects %s", (_label, config) => {
    expect(validateAgainstSchema(config)).toBe(false);
    const project = writeProject("p", config);
    expect(validateProjectConfigFile(join(project, ".sweeprc"), project).ok).toBe(false);
  });

  test("every config field has a valid and an invalid sample", () => {
    const covered = (samples: Sample[]) => new Set(samples.flatMap(([, c]) => Object.keys(c)));
    for (const field of ["$schema", ...Object.keys(CONFIG_FIELDS)]) {
      expect(covered(VALID).has(field)).toBe(true);
      expect(covered(INVALID).has(field)).toBe(true);
    }
  });
});

describe("$schema in .sweeprc", () => {
  test("loads with no warning and does not change the resolved config", () => {
    const plain = writeProject("plain", { patterns: ["dist"], depth: 2 });
    const withSchema = writeProject("schema", {
      $schema: CONFIG_SCHEMA_URL,
      patterns: ["dist"],
      depth: 2,
    });
    const warnings: string[] = [];
    const loaded = loadConfig(withSchema, undefined, {}, (m) => warnings.push(m));
    expect(warnings).toEqual([]);
    expect(loaded).toEqual(loadConfig(plain));
    expect(Object.keys(loaded)).not.toContain("$schema");
  });

  test("is accepted through an explicit --config path", () => {
    const project = writeProject("explicit", { $schema: CONFIG_SCHEMA_URL, depth: 1 });
    expect(loadConfig(tmpDir, join(project, ".sweeprc")).depth).toBe(1);
  });

  test("is accepted in the global config.json", () => {
    const globalDir = process.env.SWEEP_CONFIG_DIR!;
    mkdirSync(globalDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(globalDir, "config.json"),
      JSON.stringify({ $schema: CONFIG_SCHEMA_URL, maxSizeGB: 4 }),
      { mode: 0o600 },
    );
    expect(loadConfig(join(tmpDir, "none")).maxSizeGB).toBe(4);
  });

  test("a non-string $schema is a config error, not a silent pass", () => {
    const project = writeProject("bad", { $schema: { url: CONFIG_SCHEMA_URL } });
    expect(() => loadConfig(project)).toThrow(/"\$schema" must be a string/);
  });

  test("survives a pattern save verbatim", () => {
    const project = writeProject("roundtrip", {
      $schema: CONFIG_SCHEMA_URL,
      ignore: ["keep"],
      maxSizeGB: 3,
    });
    const configPath = join(project, ".sweeprc");
    expect(
      writeProjectSweeprc(configPath, { patterns: ["dist"], disabledPatterns: [] }, true),
    ).toBe("updated");
    const written = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    expect(written).toEqual({
      $schema: CONFIG_SCHEMA_URL,
      ignore: ["keep"],
      maxSizeGB: 3,
      patterns: ["dist"],
    });
    expect(validateProjectConfigFile(configPath, project).ok).toBe(true);
  });

  test("a new nested config inherits fields but not the parent's $schema", () => {
    // A relative $schema path is only right next to the file that holds it.
    const parent = writeProject("parent", {
      $schema: "./schemas/config.schema.json",
      ignore: ["keep"],
    });
    mkdirSync(join(parent, "child"));
    const childPath = join(parent, "child", ".sweeprc");
    expect(writeProjectSweeprc(childPath, { patterns: ["dist"], disabledPatterns: [] })).toBe(
      "created",
    );
    const written = JSON.parse(readFileSync(childPath, "utf8")) as Record<string, unknown>;
    expect(written).toEqual({ ignore: ["keep"], patterns: ["dist"] });
  });
});
