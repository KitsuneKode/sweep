# Config

## Current implemented behavior

As of the current code:

- project config file name: `.sweeprc`
- project config format: JSON
- explicit config path: `--config <path>`
- global config path: `~/.config/sweep/config.json`
  (honors `XDG_CONFIG_HOME`; `%APPDATA%\sweep\config.json` on Windows)
- `SWEEP_CONFIG_DIR` overrides the config dir entirely - tests and
  `bun run dev` set it so runs never touch real user state (config +
  `history.jsonl` live under the same dir).

Config resolution order (scalars - highest priority wins):

1. CLI overrides
2. Explicit config path if provided
3. Closest project `.sweeprc` found by walking up from the target directory
4. Global config file
5. Built-in defaults

Array merge behavior:

- `patterns` - merged and deduplicated from defaults + global + project + CLI
- `disabledPatterns` - merged from global + project + CLI, then subtracted from `patterns`
- `ignore` - merged from all layers; applied as name, glob (`*.cache`), or path-prefix excludes at scan time

## Fields

| Field              | Purpose                                                         | Default              |
| ------------------ | --------------------------------------------------------------- | -------------------- |
| `patterns`         | Extra artifact names/globs to add to defaults                   | `[]`                 |
| `disabledPatterns` | Default or merged patterns to disable for this project          | `[]`                 |
| `ignore`           | Skip matches by name, glob (`*.cache`), or relative path prefix | `[".sweep-trash-*"]` |
| `maxSizeGB`        | Optional deletion ceiling in GiB; null means no byte cap        | `null`               |
| `depth`            | Max scan depth (-1 = unlimited)                                 | `-1`                 |

`$schema` is also accepted (string only, value ignored) so editors can load
the generated JSON Schema. The field table lives in
`packages/protocol/src/config-schema.ts` (`CONFIG_FIELDS`); the parser and
`packages/protocol/schemas/config.schema.json` both derive from it. After
changing a field run `bun run --cwd packages/protocol schema:config`; the
protocol and core drift tests fail until the committed schema matches. The
build copies it to `apps/cli/dist/config.schema.json` for publication. User
docs: [docs/users/configuration.md](../docs/users/configuration.md#editor-validation).

Example `.sweeprc`:

```json
{
  "$schema": "https://unpkg.com/@kitsunekode/sweep/dist/config.schema.json",
  "patterns": ["dist"],
  "disabledPatterns": [".turbo"],
  "ignore": ["packages/vendor-patched"],
  "maxSizeGB": null,
  "depth": -1
}
```

Use `patterns` to opt into a catalog name like `dist` (opt-ins scan in as the
`dangerous` tier - never pre-selected). Use `disabledPatterns` to turn off a
default like `.turbo`. Use `ignore` to skip specific matches (by artifact name,
glob such as `*.cache`, or path prefix such as `packages/vendor`). A trailing
slash is normalized, so `ignore: ["dist/"]` also skips a top-level `dist` entry.

Globs support two wildcards: `*` matches any run of characters (including
none) and `?` matches exactly one character, so `*.tsbuildinfo` matches
`tsconfig.tsbuildinfo` and `chunk-?.js` matches `chunk-4.js` but not
`chunk-42.js`. Patterns match the artifact name only, never the path.

### Filename rationale

The file is `.sweeprc` - plain JSON, no extension. This is deliberate:

- One unambiguous name across Linux/macOS/Windows (no `.rc.json` vs `.rc` divergence).
- Dotfile convention keeps it out of the way at the repo root.
- `sweep init` writes it; sweep never rewrites or deletes a config file on its own.

### Patterns that are safe to trust

Defaults cover only machine-created, ecosystem-canonical names (`node_modules`,
`.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.vite`, `.parcel-cache`, `.nyc_output`,
`target`, `*.tsbuildinfo`) - directories nobody authors by hand. Generic names
(`dist`, `build`, `out`, `coverage`, `.venv`, `__pycache__`, …) are curated in the
catalog but ship **opt-in**: they can hold authored files, so enabling one is a
per-project decision and its matches land in the `dangerous` tier (never
pre-selected, never bulk-selectable). Sweep will never invent targets: anything
not matched by the merged pattern set is invisible to the tool. To widen scope,
add explicit patterns in `.sweeprc` or toggle catalog entries in the TUI `p`
pane; to narrow, use `disabledPatterns`.

## Safety model (applies to every command)

1. **Nothing is deleted without an explicit user action.** Scan/plan/UI are read-only.
2. **Blocked paths are hard-locked** - VCS internals and protected roots cannot be
   selected for deletion in any mode.
3. **Dangerous-tier items require individual selection plus a red confirmation dialog**
   naming the count and stating the action is irreversible.
4. **Bulk select (`a`) covers safe + caution only** - dangerous items can never enter a
   selection through a bulk shortcut.
5. **Optional byte ceiling**: a numeric `maxSizeGB` is checked before removal;
   null disables the byte cap without disabling resource or path guards.
   `--max-size-gb` supplies a per-run policy. Previews do not enforce the cap.
6. Every candidate path is revalidated inside the target directory immediately before
   deletion; failures abort that path, not the run.

## Important note

The planning docs discuss future directions such as `sweep.config.json` and
`.sweepignore`, but those are not implemented yet. Do not document them as
current behavior until the code changes.
