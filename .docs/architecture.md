# Architecture

## Current state

The repo is a Bun workspace monorepo. The private root (`sweep-monorepo`) orchestrates
workspaces; the published npm package is `@kitsunekode/sweep` in `apps/cli`. Internal
workspaces compile into `apps/cli/dist/` via the centralized bundler.

### Layering

| Layer        | Location             | Responsibility                             |
| ------------ | -------------------- | ------------------------------------------ |
| Protocol     | `packages/protocol/` | Shared types, JSON Schema artifacts        |
| Core engine  | `packages/core/`     | Config, guardrails, scan, plan, apply      |
| Display      | `packages/display/`  | Terminal formatting and progressive output |
| UI           | `packages/ui/`       | OpenTUI selection flow and state           |
| CLI          | `apps/cli/`          | Commander program, handlers, entrypoint    |
| Rust backend | `crates/sweep-*/`    | Alternate engine behind the same contract  |

### Data flow

```
CLI flags / config
       ↓
  packages/core (scan → plan → apply)
       ↓
  packages/protocol (ScanPlan, ApplyReport, ScanEvent)
       ↓
  packages/display (stdout)  or  packages/ui (interactive)
```

- `apps/cli/src/handlers/` maps subcommands (`scan`, `plan`, `clean`, `apply`, `recover`, `schema`, `ui`, default
  clean) to core engine calls.
- `sweep ui` scans via core, then hands plan editing to `packages/ui`; final
  selection compiles back to explicit candidate IDs.
- `scripts/seed-fixture.ts` and [packages/test-fixtures/src/fixtures.ts](../packages/test-fixtures/src/fixtures.ts) seed parity scenarios
  for integration tests and future JS-vs-Rust checks.

### Commands (implemented)

- `sweep` - default cleanup flow with prompt and guardrails
- `sweep scan` - scan only; `--json` and `--json-stream` for automation
- `sweep plan` - save a read-only reviewed scan plan
- `sweep clean` - explicit cleanup entrypoint
- `sweep recover --journal` - read-only intent and outcome inspection
- `sweep apply-unlock` - explicit guided removal of only proven-stale apply locks
- `sweep schema` - export the installed protocol schemas
- `sweep apply --plan` - apply a saved plan with revalidation
- `sweep ui` - OpenTUI interactive selection (TTY required)
- `sweep inspect --plan` - read-only plan provenance and totals
- `sweep stats` - retained cleanup history and estimated removed/moved totals
- `sweep completions` - bash/zsh/fish scripts generated from the installed command model
- `sweep init` / `sweep doctor` - scaffolding and environment checks

## Intended direction

The accepted direction is clearer package and engine boundaries with a
schema-first contract:

- public package: `@kitsunekode/sweep` (`apps/cli`)
- internal boundaries: protocol, core engine, display, CLI app, UI, Rust engine
- execution model: `scan`, `apply`, and `ui`, with plan-backed apply and strict
  default revalidation

See [.docs/workspace-layout.md](workspace-layout.md) for the directory map and
[.docs/product-direction.md](product-direction.md) for product intent.

## Long-term architecture decisions

- The long-term contract should be schema-first.
- A JS implementation should remain the reference behavior initially.
- Alternative engines, including Rust, should implement the same external
  contract rather than redefining product behavior.
- The interactive UI should stay a thin shell over the shared plan contract:
  local cursor/filter state is okay, but final selection must compile back into
  explicit candidate IDs.
- Selection policy should stay explicit in the plan contract so alternate
  engines can produce the same selected candidate sets from the same scan.
- The scan engine should stream candidates progressively, prefer time-to-first
  result over end-of-run theatrics, and keep memory bounded.
- The planner should compile user or UI selection rules into explicit candidate
  lists before apply.
- The core should emit rich candidate entities and grouping hints, but the UI
  should own grouping and presentation behavior.
- The non-interactive surface should support both final JSON snapshots and
  streamed NDJSON events.
- Candidate identity should be stable enough for saved plans and strict
  revalidation.
- Revalidation and apply failures should use stable structured failure codes so
  JS and Rust engines can be compared by behavior, not just free-form text.
- `ScanPlan` and `ApplyReport` should have first-class JSON Schema artifacts so
  engines in different languages can target the same machine-readable contract.
- Shared protocol defs and streaming scan events should also have schema
  artifacts so the full non-interactive contract is explicit.
- Seeded fixture scenarios should cover both small targeted failures and larger
  mixed workspace trees so engine parity can be checked at multiple scales.
- Optional fields let both engines grow the contract without a protocol bump.
  `modifiedMs` is the first: the artifact's own mtime in epoch milliseconds, one
  `lstat` per match. Both engines fill it, the schemas allow it, and the parity
  normalizers drop it because timestamps differ per checkout. Anything that
  reads it must treat "absent" as unknown, never as zero.
- `targetIdentity` and candidate `identity` bind approval to discovery's exact
  platform/device/inode identifiers. Identifiers are decimal strings, preserving
  uint64 precision through JSON. They are optional for reading legacy plans,
  required for nonempty destructive apply. Never refresh them during load,
  enrichment or sizing. Native apply requires the `planIdentity` capability;
  an older executable is refused before an apply request starts.
- Artifact matching should evolve from flat patterns toward artifact definitions
  with richer semantics.
- Saved plans should carry candidate lists, default selections, and aggregate
  risk counts so apply does not need to rediscover intent.

## Performance direction

### Linux deletion containment

Native Linux apply opens the approved root and each relative component through
safe rustix descriptors. `openat2` enforces beneath-root, no-symlink and
no-mount-crossing resolution; deletion uses descriptor-relative `unlinkat`.
The iterative remover retains at most 16 directory handles and 1 MiB of frame
metadata, reopening ancestors with identity checks as needed. It checks
cancellation between entries. Missing kernel support fails closed. Errors
after deletion starts can describe a partially removed artifact.

JS Linux apply checks a bounded current mount table before directory deletion,
including same-device bind mounts. That snapshot is not atomic with removal.
Other platforms retain their existing portable removal paths. Discovery
identities protect approved root/leaf objects, not every mutable descendant or
the final name-to-unlink race. See [resource limits](resource-limits.md).

### Implemented scan transport and UI lifecycle

The native NDJSON bridge bounds each UTF-8 line before buffering it,
structurally validates every event, and requires a matching start, discovered
and sized candidates, and consistent completion counts and bytes. A malformed
or truncated stream fails the scan instead of returning a partial executable
plan. Cancellation and non-EPIPE request-write failures stop the child process.
Decoding yields after 128 lines or 4 ms. Chunk work is serialized even when Node
resumes a paused pipe as its child exits; completion awaits the entire chain.
JSON output observes drains throughout its lifetime, preventing a producer's
intervening yield from losing backpressure completion.
Engine emit is buffered: found/updated candidates batch into
`candidates_found`/`candidates_updated` lines that flush on a 16 ms heartbeat,
at 64 pending, immediately on the first batch, on cadence inside `push`,
and once at completion. A scoped timer flushes sparse pending batches even
when no later event arrives; it exits before the terminal completion event.

`estimatedBytes` is honest about completeness: `bytesKnown === false` marks a
partial lower bound when part of a subtree was unreadable (also the pre-size
stub state during a stream). `summary.exact` is only true when exact sizing
was requested and every candidate's size is known; the UI marks partial rows
with `~`.

The TUI reveals the first candidate immediately, then coalesces discoveries and
size updates by ID over a 60 ms window, flushing at 200 pending candidates. Each
scan generation owns its timer and cancels it on abort or completion. Discovery
order remains pinned until final enrichment, and manual selection decisions
survive that reconciliation. The strip reports unresolved sizes separately from
found artifacts. A failed generation stays incomplete after its error is
dismissed; apply and plan export require successful finalization. A completed
scan with skipped directories remains usable and is explicitly labeled partial.

Rust discovery uses a fixed LIFO/steal worker pool (at most eight threads).
Sizing uses one shared eight-thread Rayon pool across candidates and nested
subdirectories. Its external dispatcher admits at most 32 candidate jobs,
behind a 256-entry channel. Directory subdivision batches at 64 paths and
three parallel levels; deeper sizing uses a local LIFO, and leaf metadata does
not retain one allocated path per file. Hardlink dedupe is per artifact;
discovery identities, admitted paths and candidates use cumulative bounds;
concurrent sizing uses separate shared live reservations returned on completion.
See [resource limits](resource-limits.md) for
numbers, failure behavior and the difference between logical charges and RSS.
Worker panic stops the walk and propagates failure; idle workers back off
instead of spinning indefinitely. JS uses one global 16-worker traversal queue,
incremental 32-entry enumeration, and 32-name metadata batches; abort listeners
are removed on exit and sparse sizing batches flush on a 16 ms timer. Both
engines use budgeted apparent metadata sizing, with no external `du` shortcut.
Node uses native `opendir`; Bun's array-backed `fs.Dir` is bypassed with one
bounded Node enumeration child per operation. Missing Node fails explicitly
when selecting JS under Bun. Standalone builds embed a matching Rust engine,
which is extracted lazily into an owned private temporary directory; help and
version do not extract it. The npm distribution keeps Node-compatible bundles.
Apparent mode counts file
and symlink lengths once per inode inside each artifact; directory metadata is
excluded. Cross-artifact totals remain estimates rather than physical reclaim. Both engines recheck queued directories and avoid intentionally
following leaf symlinks; pathname-to-open races remain a documented limitation.

Queue totals cache by candidate, selection and visible-list identity, so cursor
moves and progress ticks reuse totals. Selection changes reuse structural grouping and sorting and update selection
counts. Scope indexing is iterative and separately bounded; exceeding its
budget suppresses only the folder index with visible feedback, retaining every
candidate in the main list. Rendering still needs real-terminal qualification.

- Optimize for time-to-first-result.
- Keep memory bounded.
- Prefer a single traversal stream with bounded worker pools.
- Use adaptive size refinement instead of blocking on exact size for every
  candidate.

## Cross-platform direction

- Treat Linux, macOS, and Windows as first-class targets for behavior.
- Correctness must not depend on Unix-only shell utilities.
- Platform-specific accelerators are acceptable, but only as optional fast
  paths that do not change semantics.

## Safety direction

- Hard guardrails remain non-negotiable.
- Risk should be represented with tiers plus rule-level reasons.
- Dangerous selections should require stronger interaction or flags.
- Apply should support both inline convenience and saved-plan execution, but
  always compile to explicit candidate sets before deletion.
- Apply revalidation should reject entries whose symlink or entry type no longer
  matches the saved plan.

## Apply-time safety model

The gap between scan and apply is a trust boundary - the tree may have changed.
Both engines re-validate before deleting:

- **Lexical containment** - every candidate path must resolve inside the plan
  target (`isPathWithinRoot` / `is_path_within_root`); the target root itself
  and VCS metadata segments are reported as `protected_path` failures rather
  than deleted.
- **Type drift** - symlink-state or entry-type changes since the plan are
  rejected (`changed_symlink_state` / `changed_entry_type`).
  Both scanners capture root identity before traversal and leaf identity at
  discovery. Apply refuses missing/replaced roots and fails candidates whose
  identity differs from that snapshot. Legacy plans must be rescanned.
  Rust pins each revalidated leaf's filesystem identity during apply and checks
  it again at deletion. JS compares exact BigInt identities across its begin
  callback. Same-type replacements in those windows fail rather than deleting
  the replacement. Pathname operations are still not atomic.
- **Realpath containment** - a lexical check alone misses an ancestor swapped
  to a symlink after scanning (`proj/sub` → `/etc` would make `rm` recurse
  outside the target). Both engines canonicalize the target root and each
  non-symlink candidate and require real containment. Every candidate also has
  its canonical parent checked for containment and VCS metadata. A symlink
  leaf is unlinked without canonicalizing or following its target.
- **Size ceiling** - `sweep apply --plan` enforces an explicitly configured
  `maxSizeGB` just like the
  interactive flows; a saved plan is not a trusted lane around the cap
  (`--force-large --yes` to bypass, matching `clean`). Before destructive apply,
  both engines refresh selected, revalidated, deduplicated entries using the
  plan's sizing mode and refuse unknown totals or observations above the cap.
  This is a pre-apply observation ceiling, not an atomic physical-reclaim cap:
  concurrent changes after sizing remain possible. Preview totals stay estimates. Confirmation labels selected size, and
  progress/summary report estimated removed or moved bytes rather than promised
  physical reclaim.
- **Interrupted deletes** - SIGINT during apply stops scheduling new work,
  lets in-flight removals finish, and reports exactly what was deleted
  (exit 1). Native apply uses an explicit plan/start/cancel NDJSON channel,
  not process termination. On Unix its child runs in a separate process group
  so terminal SIGINT reaches the host without killing the report writer. On
  Windows a console handler sets the same atomic cancellation flag. It sends
  begin/deleted events and a final report with
  one outcome per unique selected ID: deleted, failed, covered by a completed
  ancestor/duplicate operation, or unattempted. The host drains that report
  before exit. A 30-second cancellation watchdog reports unknown outcomes if
  force-kill is necessary. A process failure or malformed report after apply
  begins also reports unknown outcomes; destructive operations are never
  automatically retried.
  Both engines recheck cancellation after the begin callback and before the
  destructive operation. Native size preflight polls cancellation within each
  subtree and refunds live sizing reservations on exit. A blocked filesystem
  syscall cannot be interrupted by that flag. Native covered-outcome alias keys
  are frozen before deletion; removing a parent cannot change report identity.
  The TUI session owns apply receipts outside React. View failure cancels and
  drains active work before terminal teardown; it cannot erase a trusted report
  or turn into an ordinary user abort.
  Direct native apply also handles Unix SIGINT/SIGTERM cooperatively. The
  non-control command flushes its JSON partition and exits 1 on interruption;
  the control command returns its terminal report for the host to interpret.
  Windows console cancellation is installed for both native apply modes.
  Engines without this capability are refused before native apply starts;
  upgrade the native package or explicitly choose JS. Scan cancellation still
  terminates its read-only child.
- **Plan files are untrusted** - `loadPlan` requires a regular file under
  64 MB, then validates against the ScanPlan schema. Engine apply reports
  are validated against the ApplyReport schema for the same reason:
  `SWEEP_ENGINE_PATH` can point the subprocess at any binary.
- **One checked engine per operation** - the first native engine use in a
  process (the `--engine auto` probe, or the first scan, tracked check,
  discovery, doctor or apply call under `--engine rust`) binds the file it
  resolved: real path, device/inode, size, mtime/ctime and a SHA-256 from a
  fresh read. Every later engine spawn in that process (a CLI command or a
  whole terminal UI session) resolves again, re-runs the trust check, and must
  land on that same file, or it is refused; restarting sweep binds again.
  `acquireRustEngine` in `packages/core/src/rust-engine.ts` is the only way
  to get an engine path to spawn. The packaged CLI and UI bundles each carry
  their own copy of that module in one Bun process, so the binding (and the
  probe cache) live on `globalThis` under
  `Symbol.for("@kitsunekode/sweep.engineBinding.v1")`: created once,
  non-writable and sealed, and validated on every read, failing closed.
  `scripts/smoke-engine-binding-ui.py` proves it on the built bundles.
- **Apply runs the bound engine and nothing else** - after the capability
  check and payload serialization, immediately before the spawn, apply
  re-reads the engine and compares the SHA-256 with the bound one
  (metadata alone cannot prove unchanged bytes on filesystems with coarse
  timestamps), then spawns the real path. Right after the spawn, before any
  plan is written, the path is re-checked (metadata only) and on Linux the
  child's `/proc/<pid>/exe` must be the same file, else the child is killed.
  Any mismatch refuses with `engine_unavailable`, nothing removed, journal
  unattempted. macOS and Windows have no process-image check, so there the
  remaining window is the spawn call itself (Windows also refuses to replace
  a running image). Implemented in `packages/core/src/engine-identity.ts`.
- **Engine trust (POSIX)** - the engine file and every directory above it
  must be owned by you or root (when running as root, also by the user in a
  valid `SUDO_UID`) and must not be group- or world-writable, whatever the
  group. This is stricter than the config rule, which allows group-write for
  your primary group: a primary group is not proof of a private group, and
  this program deletes files. Sticky directories (such as `/tmp`) are
  exempt from the write check. Consequences: a Homebrew prefix with
  group-writable `admin` directories makes `--engine auto` fall back to JS
  until the prefix is tightened (`chmod g-w`); an elevated run needs a
  root-owned install, an install owned by the `SUDO_UID` user, or
  `--engine js`. Explicit `--engine rust` refuses instead of falling back.
- **Native engines only** - a `#!` script at the engine path is refused
  unless `SWEEP_ALLOW_SCRIPT_ENGINE=1`, a development and test opt-in. A
  script's process image is its interpreter, so the Linux image check cannot
  apply to it.
- **Nested + duplicate candidates** - `deduplicateNestedEntries` drops any
  entry inside a retained parent (and exact-path repeats from crafted
  plans) so one path is never deleted or counted twice.

### Trash mode

`--trash` turns apply into a move: `clean()` renames each entry into
`<target>/.sweep-trash-<iso-timestamp>/` preserving the target-relative
path. Renames are same-filesystem and atomic; `rename` on a symlink moves
the link, never the target, so trashing a symlink stays unlink-equivalent
in safety terms. Nested dedupe still applies - a retained parent's move
carries its children. The trash root is rmdir'd if every move fails (no
bare husks). Trash dirs are default-ignored (`ignore: [".sweep-trash-*"]`)
so they can't be re-selected; the user purges by deleting the dir. Trash
is JS-engine only - the CLI falls back from `--engine rust` with a warning.
`relative()` refuses entries outside `trashRoot` (defense in depth under
the apply-time containment checks).
The trash root is pinned by canonical path and exact filesystem identity.
Recreating it at the same spelling fails before moving a candidate. These
pathname rechecks narrow races; they do not create an atomic handle boundary.

### Apply authority and overlap locks

Apply journals remain in the selected config directory, but apply mutual
exclusion does not. `beginApplySession` registers every armed apply in one
stable per-user authority namespace independent of `SWEEP_CONFIG_DIR` and of
shell-specific HOME/XDG overrides. The account home comes from the
operating-system account database rather than `$HOME` (the user profile comes
from `GetUserProfileDirectoryW` for the Windows process token rather than
`%USERPROFILE%`): Linux uses
`<account-home>/.local/state/sweep/apply-authority`, macOS uses
`<account-home>/Library/Application Support/sweep/apply-authority`, and
Windows uses `<token-profile>/AppData/Local/sweep/apply-authority`. These are
locations another local user cannot create before the victim, avoiding a
world-writable-directory squatting denial of service. On Linux, an already
existing private `/run/user/<uid>/sweep/apply-authority` is also scanned for
legacy overlap evidence, but it is never created or selected as the write
location and cannot be redirected by `XDG_RUNTIME_DIR`. The absolute
`SWEEP_APPLY_AUTHORITY_DIR` override exists only for tests and is refused
unless `SWEEP_FAULT_INJECTION=1` is set explicitly. POSIX authority
directories must be private (`0700`) and owned by the current user; malformed
or symlinked lock state is conservative evidence, never something apply
treats as reusable.

Registration scan-and-insert is serialized by a registry mutex published as a
fully formed regular file: the owner record is written and fsynced at a hidden
staging path, then hard-linked to `registry.lock` atomically. Hard-link
creation fails if the mutex already exists, so there is no ownerless or
partially written registry-critical-section window and a stalled registrar
cannot later write into a replacement mutex. Session lock directories and
owner records are created exclusively, session IDs must be single safe path
segments, and owner updates replace `owner.json` by atomic rename followed by
directory sync where the platform supports it. If initial owner publication
or its directory sync fails after the session directory is created, the exact
new record and empty directory are rolled back; later child-registration
update failures keep the newest evidence because deleting it would erase
cleanup evidence. The registry mutex is held only for the small overlap scan
and insertion critical section.
Device/inode lineage excludes zero placeholders. On Linux, mount-table source
paths cover both a target inside a bind mount and bind mounts inside the
target tree. Filesystem-relative mountinfo roots are resolved through
same-device visible mount points rather than treated as host-root-relative
paths; user-namespace regressions prove a nested-filesystem bind mount in
both acquisition orders. Owner records bound retained mount-source evidence;
if that bound overflows, the overlap check fails closed instead of risking
loss of the decisive source path. This remains best-effort evidence for local
mounts: network filesystems with weak `mkdir`/rename semantics or incomplete
mount identity are outside the guarantee even though owner records still fail
closed.

Overlap is evaluated against canonical targets, not path spelling. Exact,
ancestor, and descendant canonical paths conflict across different config
directories. Symlink aliases canonicalize to the same target. Device+inode
lineage is recorded as a second check so bind-mount or volume aliases that
share a directory identity at disjoint path strings also conflict; placeholder
zero inode identities never match. Disjoint roots are admitted concurrently.

Every owner record carries a machine identity, boot identity, uid, pid,
Linux PID-namespace inode where available, process-start evidence where the
platform exposes it, executable path, journal
path, target identity, and creation time. Machine and boot evidence is read
from kernel/OS sources in normal operation. `SWEEP_APPLY_HOST_ID` and
`SWEEP_APPLY_BOOT_ID` exist only as deterministic regression seams and are
ignored unless `SWEEP_FAULT_INJECTION=1` is explicitly set. Linux uses
machine-id, boot_id, `/proc` start ticks, and executable
identity. macOS uses the I/O platform UUID, boot time when available,
`proc_pidinfo(PROC_PIDTBSDINFO)` start evidence, and `proc_pidpath` image
evidence; Windows uses the machine GUID, boot time when available,
`GetProcessTimes`-derived start evidence, and `QueryFullProcessImageName`
image evidence. Process proof uses direct `bun:ffi` kernel/libproc calls when
available; the Node-compatibility fallback never resolves proof tools through
PATH or the caller's working directory and uses only fixed system executable
paths with a clean system environment and timeout. A live
owner or destructive child is reported only when its start and image proofs
match; otherwise proof remains uncertain. A hostname fallback is forensic
metadata only and never proves a shared-filesystem lock is local. Before a
native destructive child receives input, the host synchronously records its
pid, executable, and process-start evidence when the platform probe exposes it
in the owner record; successful PID registration is mandatory before input and
failure to record kills the child before input. If spawn identity verification
cannot obtain a pid, no request is written to the child.

There is no automatic stale-lock deletion. `sweep apply-unlock` is the explicit
user action. For a lock with a readable, valid owner record, it removes that
lock only when the owner is proven gone on the same strong machine identity,
user, and (on Linux) PID namespace: a known boot boundary, an in-process JS
owner whose pid is absent, a non-destructive registry owner whose pid is
absent, or a Rust owner whose host pid and every registered destructive child
pid are absent. Owner records written before PID-namespace evidence existed,
and records in a different namespace, remain uncertain rather than treating
PID absence as proof. Live, suspended, cross-host, different-user,
reused/uncertain pid, malformed, unreadable, and unregistered-native-owner
cases are kept.

Age-based incomplete cleanup is much narrower: it applies only to a session
lock directory whose `owner.json` is confirmed absent by `ENOENT` and whose
mtime is older than the 30-second acquire grace age. A record that exists but
cannot be read or parsed is invalid evidence, not a missing record, and is
kept for inspection. An ownerless `registry.lock` directory is legacy or
corrupt state rather than a state the current atomic file protocol can create;
it is never age-removed automatically and must be inspected manually.

Cleanup operations are serialized by a separate conservative cleanup mutex so
one cleanup cannot use a stale snapshot to move a replacement registry mutex
created after another cleanup finished. A crashed or uncertain cleanup mutex
is kept for manual inspection rather than automatically replaced, because
replacing it would recreate the race it exists to prevent. Proven deletion is
then a compare-and-delete tombstone rename: the exact file or directory inode
and owner identity are re-verified after the atomic rename, owner absence is
re-proven on the tombstone, an owner that appeared in an incomplete lock
restores that lock, and changed or replacement locks are restored rather than
deleted. The command reports kept locks and exits as a warning when
uncertainty remains. Windows symlink/junction overlap is documented but
platform execution coverage remains limited because NTFS junction semantics
differ from POSIX symlinks and the suspended-owner test is Unix-signal-specific.

### History

`executePlanDeletion` appends one JSONL line per apply to
`<configDir>/history.jsonl` (ts, targetDir, engine, deleted, bytesFreed,
failed, interrupted, trashDir). Best-effort: a failed write never fails the
apply. `sweepConfigDir()` resolves `$XDG_CONFIG_HOME/sweep` (or
`%APPDATA%/sweep`, else `~/.config/sweep`) - `SWEEP_CONFIG_DIR` overrides
it entirely, which is how tests and `bun run dev` keep user state clean.
`readHistory` opens and fstats the same regular handle, reading at most 8 MiB
across the active log and newest archives. Symlinks and malformed/oversized
records are rejected; POSIX files are private (0600). Rotation renames whole
logs after 16 MiB to unique archives, retaining four, instead of rewriting a
concurrently appended inode. Windows privacy follows the config directory ACL.
Stats describe this retained window and estimated removed or moved bytes,
not lifetime totals or measured physical reclaim. Best-effort history is not
a crash-durable recovery journal.

### Windows filesystem identities

The Rust filesystem layer uses stable `OpenOptionsExt` and
`GetFileInformationByHandle` for volume, file index and link count. The owned
metadata handle opens the leaf without following reparse points, permits
read/write/delete sharing, and closes on return. Discovery, apparent hardlink
sizing and apply checks share this implementation. Stable Rust's `DirEntry`
metadata cannot supply these identity fields. Failed identity reads mark sizing
incomplete or refuse the operation. Windows root identity and volume checks now
match the Unix intent; actual NTFS/ReFS/SMB execution still needs qualification.

### Terminal-output safety

Filenames are attacker-controlled bytes. POSIX names may contain ESC and
other control characters, so every path/name that reaches a terminal is
escaped `ls -b`-style (`\xNN`, `\uNNNN`) by `sanitizeTerminalText` in
`packages/protocol` - applied in the display layer, the TUI row/line
builders, and guardrail/error messages (`printError` sanitizes centrally,
keeping `\n`/`\t` for composed messages). A hostile `node_modules`-matching
directory cannot inject ANSI into scan output, the TUI, or error text.

### Selection and matcher costs

UI rows cache ordering/group membership independently of selection. Selection
changes reuse item rows and refresh header counts; queued/unqueued filters still
recompute membership. Sidebar topology/order is cached per candidate generation
and selected statistics use one postorder pass. Content caches are bounded.
Glob question marks consume Unicode scalars in both engines, with Unicode
lowercasing on case-insensitive platforms; pattern limits count scalars too.
Native iterator/file-type errors count the directory as partially skipped once.
Async pools stop claiming jobs on failure and drain admitted work before rejecting.

## CLI output backpressure

JSON output uses a shared writer with a 64 MiB queued-byte ceiling and a
30-second drain timeout. Drain/error/close listeners are removed after every
wait; pipe failure produces a nonzero exit instead of a truncated-success claim.
For `scan --json-stream`, JS traversal and sizing await the consumer's drain
when needed. The native bridge pauses stdout reads so Rust's existing bounded
event channel transmits pressure to its workers. This hook is absent for the TUI
and ordinary scans, preserving their existing scheduling.

Bun 1.4.2's stdout can return `false` while its Node-compatible
`writableNeedDrain` and `writableLength` report false/zero. The writer tracks the
return value and waits for the actual drain rather than a zero-byte callback in
that state. A delayed-consumer CLI regression covers this truncation case.
Both entrypoints share EPIPE handling: structured output owns its failure,
human read-only pipes retain normal `head` behavior, and active apply cancels
further scheduling without killing the outcome/history path.
