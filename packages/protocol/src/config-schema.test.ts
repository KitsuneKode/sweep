import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildConfigSchema,
  CONFIG_FIELDS,
  CONFIG_FILE_KEYS,
  CONFIG_SCHEMA,
  CONFIG_SCHEMA_KEY,
} from "./index.js";

const COMMITTED = join(import.meta.dir, "..", "schemas", "config.schema.json");

describe("config.schema.json", () => {
  test("the committed file is what the generator produces from CONFIG_FIELDS", () => {
    // Fails when a field changes without `bun run --cwd packages/protocol schema:config`.
    const committed = JSON.parse(readFileSync(COMMITTED, "utf8")) as Record<string, unknown>;
    expect(committed).toEqual(buildConfigSchema());
    expect(CONFIG_SCHEMA as Record<string, unknown>).toEqual(buildConfigSchema());
  });

  test("declares exactly the config fields plus $schema and nothing else", () => {
    const properties = (CONFIG_SCHEMA as { properties: Record<string, unknown> }).properties;
    expect(new Set(Object.keys(properties))).toEqual(new Set(CONFIG_FILE_KEYS));
    expect(Object.keys(properties)).toHaveLength(CONFIG_FILE_KEYS.length);
    expect(CONFIG_FILE_KEYS).toContain(CONFIG_SCHEMA_KEY);
    for (const field of Object.keys(CONFIG_FIELDS)) expect(CONFIG_FILE_KEYS).toContain(field);
    expect(CONFIG_SCHEMA.additionalProperties).toBe(false);
  });

  test("is a draft 2020-12 schema like the other protocol artifacts", () => {
    expect(CONFIG_SCHEMA.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(CONFIG_SCHEMA.$id).toBe("https://kitsunekode.dev/sweep/schemas/config.schema.json");
  });
});
