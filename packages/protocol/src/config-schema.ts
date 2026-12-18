/**
 * Single source of truth for the `.sweeprc` / global `config.json` shape.
 *
 * The core parser (`packages/core/src/config.ts`) reads `CONFIG_FIELDS` to
 * decide which keys exist and what type each must be, and
 * `buildConfigSchema()` turns the same table into the published
 * `schemas/config.schema.json`. A drift test regenerates the schema and
 * compares it with the committed file, so editing a field here without
 * running `bun run --cwd packages/protocol schema:config` fails CI.
 */

/** Editors read this key to find the JSON Schema; the parser ignores its value. */
export const CONFIG_SCHEMA_KEY = "$schema";

/** Where the published schema is served from (the npm package's `dist/`). */
export const CONFIG_SCHEMA_URL = "https://unpkg.com/@kitsunekode/sweep/dist/config.schema.json";

/** Cap shared with the parser's merged-list guard (`MAX_MERGED_PATTERNS`). */
export const MAX_CONFIG_LIST_ENTRIES = 512;

export type ConfigFieldKind = "string[]" | "number";

export interface ConfigFieldSpec {
  readonly kind: ConfigFieldKind;
  readonly description: string;
  /** `number` fields only: JSON `null` is a meaningful value. */
  readonly nullable?: boolean;
  /** `number` fields only: must be a whole number. */
  readonly integer?: boolean;
  /** `number` fields only: inclusive lower bound. */
  readonly minimum?: number;
}

export const CONFIG_FIELDS = {
  patterns: {
    kind: "string[]",
    description:
      "Extra artifact names or globs to scan for, added to the built-in defaults. Opt-in catalog names (dist, build, ...) land in the dangerous tier.",
  },
  disabledPatterns: {
    kind: "string[]",
    description: "Default or merged patterns to turn off for this project.",
  },
  ignore: {
    kind: "string[]",
    description:
      "Matches to skip, by artifact name, glob (*.cache), or path prefix relative to the scan root (packages/vendor).",
  },
  maxSizeGB: {
    kind: "number",
    nullable: true,
    minimum: 0,
    description:
      "Deletion ceiling in GiB. null means no byte cap; 0 is a zero cap. A project null disables a global cap (sweep warns).",
  },
  depth: {
    kind: "number",
    integer: true,
    minimum: -1,
    description: "Maximum scan depth. -1 means unlimited.",
  },
} as const satisfies Record<string, ConfigFieldSpec>;

export type ConfigFieldName = keyof typeof CONFIG_FIELDS;

/** Every key a config file may hold: the fields plus `$schema`. */
export const CONFIG_FILE_KEYS: readonly string[] = [
  CONFIG_SCHEMA_KEY,
  ...Object.keys(CONFIG_FIELDS),
];

function fieldSchema(spec: ConfigFieldSpec): Record<string, unknown> {
  if (spec.kind === "string[]") {
    return {
      description: spec.description,
      type: "array",
      items: { type: "string" },
      maxItems: MAX_CONFIG_LIST_ENTRIES,
    };
  }
  const base = spec.integer ? "integer" : "number";
  return {
    description: spec.description,
    type: spec.nullable ? [base, "null"] : base,
    ...(spec.minimum !== undefined ? { minimum: spec.minimum } : {}),
  };
}

/** Build the JSON Schema for a sweep config file from `CONFIG_FIELDS`. */
export function buildConfigSchema(): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    [CONFIG_SCHEMA_KEY]: {
      description: "JSON Schema reference for editor validation and completion. Ignored by sweep.",
      type: "string",
    },
  };
  for (const [name, spec] of Object.entries(CONFIG_FIELDS) as Array<[string, ConfigFieldSpec]>) {
    properties[name] = fieldSchema(spec);
  }
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://kitsunekode.dev/sweep/schemas/config.schema.json",
    title: "SweepConfig",
    description:
      "sweep project config (.sweeprc) and global config (config.json). Unknown keys are rejected.",
    type: "object",
    additionalProperties: false,
    properties,
  };
}

/** The committed file's exact text: two-space JSON plus a trailing newline. */
export function renderConfigSchema(): string {
  return `${JSON.stringify(buildConfigSchema(), null, 2)}\n`;
}
