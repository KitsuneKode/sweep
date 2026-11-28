---
title: Where your space goes
description: Read-only storage breakdowns with sweep space.
---

`sweep space` answers a different question from cleanup: where is storage going
across a home directory, volume, or selected folder? It is strictly read-only.
It does not queue, plan, move, or remove anything, and it does not create a
saved plan.

```sh
sweep ui --view space
sweep space
sweep space ~/Projects
sweep space / --scope volume --verbose
sweep space ~/Projects --json
sweep space ~/Projects --json-stream --redact
sweep space ~ --metric apparent --no-cache
```

The human report is a compact storage card: total walked bytes, free space,
a segmented category bar, and the largest categories first. `--quiet` prints a
single summary line. `--verbose` shows every non-empty category that fits the
terminal. `--metric apparent` emphasizes file sizes rather than allocated disk
blocks; JSON includes both measurements when they are known.

## Categories

Every walked file name is assigned to exactly one of eleven buckets: Apps,
Developer, Photos, Videos, Music, Documents, Downloads, System data, Caches,
Trash, and Other. Personal folders win over artifact names inside them, so a
`node_modules` directory inside Downloads remains Downloads. Personal media and
documents are always information-only.

The current classifier is intentionally conservative and heuristic. It uses
well-known folder names, Sweep's artifact catalog, cache locations, Trash
locations, file extensions, sealed bundle suffixes, and Linux mount identity.
It does not inspect file contents.

## Read-only contract

`sweep space` accepts no deletion or selection authority flags. These fail with
exit code 2 rather than being ignored: `--yes`, `--dry-run`, `--trash`,
`--force-large`, `--allow-dangerous`, and `--include-dangerous`. Cleanup scan
filters such as `--pattern`, `--ignore`, `--depth`, `--idle`, and
`--max-size-gb` are also refused because a space report covers the whole tree.

The JSON document has `readOnly: true`, exactly eleven `info_only` categories,
and an empty `actions` array. `--json-stream` emits the versioned NDJSON
`space_started` / `space_progress` / `space_completed` lifecycle instead of one
final document. `--redact` replaces the target and mount location with closed
placeholders such as `<target>` and `<volume-1>` and omits progress paths across
JSON, NDJSON, human output, and failure diagnostics. It contains aggregate counts and bytes only; it
does not contain per-file paths, candidate IDs, selections, or executable
commands. Export the schema with:

```sh
sweep schema
```

The artifacts are `space-report.schema.json`, `space-event.schema.json`, and
`space-cache.schema.json` in the `schemas` field.

## Coverage and platform scope

The first implementation uses Sweep's existing JavaScript scanner on Linux. It
inherits the scanner's concurrent traversal, inode loop protection, hardlink
accounting, and `balanced` / `low-memory` resource profiles:

```sh
sweep space ~ --resource-profile low-memory
```

Other volumes encountered below the target are not descended; they are reported
as scope exclusions. Unreadable entries and hardlink-accounting caps make
`coverage.complete` false and add explicit incomplete reasons instead of
pretending the total is exact. Network, FUSE, virtual, and unverified mounts are refused by this
JavaScript fallback rather than given authoritative-looking totals. macOS and
Windows currently fail closed until their native space engines are qualified.

Unless `--no-cache` is passed, a completed report publishes only an aggregate,
path-free `space-cache.json` snapshot beside Sweep's other config state. The
snapshot is keyed with HMAC-SHA256 using a local `0600` per-install salt; it
contains counts, bytes, coverage enums, volume totals, and the fixed category
IDs, but no target path, mount label, project name, filename, or free-text
warning. Interactive scans use a matching snapshot only as a stale instant-start
label while a fresh scan runs. `--no-cache` ignores and does not write it. Every
final report is freshly scanned.

`sweep ui --view space` shows the same eleven-category report interactively.
It has no queue, review, deletion, cache-clean, Trash, or `c` handoff action.
Opening `sweep ui` inside the home directory also starts in this read-only
Space view; explicitly requesting the projects or full view on `~` remains
refused.

`sweep space` reports; it never cleans. To review developer artifacts, open a
specific project with `sweep ui <project>` and use the normal review and
confirmation flow.
