# Testing

How sweep tests are organized, how to run them locally, and how to exercise
interactive behavior (prompts, TUI) without guessing.

## Layout

| Location                          | What runs there                                                         |
| --------------------------------- | ----------------------------------------------------------------------- |
| `packages/core/src/*.test.ts`     | Config, scanner, guardrails, planner, engine, plan validation           |
| `packages/test-fixtures/src/`     | Shared fixture seeding for core and integration tests                   |
| `packages/protocol/src/*.test.ts` | Protocol types and shapes                                               |
| `packages/display/src/*.test.ts`  | Formatting and grouping helpers                                         |
| `packages/ui/src/*.test.ts`       | TUI state machine                                                       |
| `apps/cli/src/*.test.ts`          | Exit codes, `makeProgram()` factory                                     |
| `tests/integration/`              | Cross-package CLI, build, engine contract, seed script                  |
| `tests/fixtures/*/`               | Golden engine contract fixtures (`request.json` + `expected.plan.json`) |
| `tests/support/`                  | Helpers shared by integration tests (e.g. plan normalization)           |
| `crates/**`                       | Rust unit tests + `parity.rs` (cargo)                                   |

**Rule of thumb:** unit tests live next to the code they cover; `tests/` is only
for integration and engine parity.

## Commands

```bash
# The whole ladder: fixture sync, goldens, check, rust, engine probe - one
# report, skips carry reasons, nonzero exit on any failure
bun run verify

# Release shape too: preflight, pack preview, standalone binary smoke
bun run verify -- --all

# Iterate on one step
bun run verify -- --step rust
bun run verify -- --fail-fast   # stop at first failure
bun run verify -- --json        # machine-readable step report

# Full gate (all workspace packages + integration + doc links)
bun run check

# Everything that has a test script
bun run test

# Single package
cd packages/core && bun test
cd apps/cli && bun test

# Integration only (from repo root)
cd packages/integration-tests && bun run test

# Rust
cargo test --workspace
```

Integration tests that invoke the bundled CLI require a prior build:

```bash
bun run build   # apps/cli/dist/sweep.js
bun run test
```

Turbo wires this via `test` → `dependsOn: ["^build"]`.

> [!WARNING]
> Never run bare `tsc -b` in this repo. The package typecheck is `tsc
> --noEmit`; a bare build emits `.js` next to each `.ts` source, Bun resolves
> the stale `.js` over your edits, and `bun test` double-registers every
> compiled `*.test.js`. Symptoms: changes "not taking" in tests, or test
> counts doubling. Clean up by deleting untracked `.js` that have a `.ts`
> sibling.

## Engine contract fixtures

Table-driven parity between the JS scanner and (optionally) the Rust binary.

Each fixture directory under `tests/fixtures/<name>/` contains:

- `request.json` - scan options (`exact`, `selectionPolicy`, …)
- `expected.plan.json` - normalized golden `ScanPlan`

`tests/integration/engine-contract.test.ts` runs every fixture against the JS
engine. Rust cases run only when `target/debug/sweep-engine` exists (skip
otherwise - CI Rust workflow builds it).

Regenerate a golden after intentional JS plan changes:

```bash
bun run scripts/sync-fixture-trees.ts
bun run scripts/generate-parity-fixture.ts -- tests/fixtures/node_modules-only
```

Parity normalizers omit filesystem identities and timestamps, which vary with
the checkout. Contract tests separately require identities and compare JS/Rust
identities on the same fixture; saved-plan tests preserve replacements after
serialization and load. TUI tests verify that a rescan's root identity survives
queued and single-row plans. Missing snapshots and older engine capabilities
must fail before destructive work.

### Fake engines and other fixture processes

A `#!` fake engine that can outlive one request (a stuck engine, a reader
that never answers) is spawned by the code under test, often into its own
process group, so the test cannot rely on that code to kill it. Use
`@kitsunekode/sweep-test-fixtures/processes`:

- put `fixtureLifeline(registry)` right after the `#!` line. The fixture
  records its pid, exits when its parent dies, and exits after 60 s at most.
- in `afterEach`, `await reapFixtureProcesses(registry)` before removing the
  temp dir, then `assertNoLeakedFixtures(leaked)` after cleanup. Survivors
  are SIGKILLed by process group and waited out, and the test fails.
- for processes the test spawns itself, `await killAndReap(child)` in
  `finally`.

`/bin/sh` fixtures that sleep should `exec sleep` so a kill reaches the
sleeping process instead of orphaning it.

## Scan engines

| `--engine`       | Behavior                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `auto` (default) | Rust when a `sweep-engine` binary resolves, otherwise JS - no flags needed                 |
| `rust`           | Rust subprocess; honors `.sweeprc` and CLI scan flags (`--pattern`, `--ignore`, `--depth`) |
| `js`             | TypeScript scanner - deterministic, honors `.sweeprc` and CLI flags                        |

Rust scan uses the native engine for progressive hooks (`onEntry` / `onEntrySized`) and exact
sizing when the `sweep-engine` binary is available. `apply` resolves the same way; `--trash`
always runs on the JS engine (Rust apply has no trash support) with a warning when it has to
fall back.

```bash
cargo build -p sweep-engine-cli
bun run dev -- scan . --engine rust
```

Set `SWEEP_ENGINE_PATH` to point at a custom binary. Fake engines written as
`#!` scripts are refused unless `SWEEP_ALLOW_SCRIPT_ENGINE=1` is set (tests
that use them set it in `beforeAll` and restore it in `afterAll`). A test that
replaces the engine at the same path inside one process must call
`resetRustEngineBindingsForTest()`, because the first use binds the engine for
the process. `python3 scripts/smoke-engine-binding-ui.py --mode ui-binds|cli-binds`
(Linux PTY, needs `target/release/sweep-engine` and a built `apps/cli/dist`)
checks that the packaged CLI and UI bundles share that binding.

### Engine A/B comparison

Inside `sweep ui`, `E` swaps the scan engine and rescans the same tree in place.
The completion notice reports the new engine's time against the previous run
(`rust 273ms vs js 311ms`), and the header chip keeps the active engine's last
duration (`rust·263ms`). `E` is global but never fires while a text field owns
the keyboard.

For repeatable numbers outside the TUI:

```bash
bun run bench                                    # every tests/fixtures/ tree
bun run bench -- path/to/tree --runs 9           # a specific tree
bun run bench -- --synth /tmp/big                # synthesize a deep tree first
bun run bench -- --json                          # machine-readable rows
bun run bench -- --cold                          # drop page cache before each run
```

`--cold` (also `SWEEP_COLD=1` on `sweep scan|clean|plan|ui`) does what a cold
start can honestly do in-process: the engine probe memo is bypassed (a fresh
`--version` spawn per resolution) and the page cache is dropped via
`/proc/sys/vm/drop_caches` when the process is root. When the drop is not
permitted the output says so - `drops:0/N` in the bench table, a `note:` on
stderr for the CLI (and before the TUI mounts for `ui`, plus a `· cold`
marker on the scan-complete notice) - so warm numbers never pose as cold.

For real cold numbers - the ones a first-run user gets - run the
drop-per-iteration harness as root:

```bash
sudo bun run scripts/bench-cold.ts ~/Projects                 # 5 cold runs
sudo bun run scripts/bench-cold.ts ~/Projects --both          # cold vs warm
sudo bun run scripts/bench-cold.ts ~/Projects --bin ./sweep   # standalone binary
```

Each run reports wall time (spawn + module load + scan + print - what the
user waits for) and the engine's own `elapsedMs` from `scan_completed`.
Trust the median. The manual equivalent for a single run:

```bash
sudo sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches' && sweep scan ~/Projects --json-stream
```

What neither covers: JIT/module warmth beyond the spawned process (already
cold per invocation), and macOS/Windows have no unprivileged drop
(`purge`/admin tools needed).

Runs are interleaved after one warmup each so page-cache bias lands evenly;
the verdict line compares medians and the parity column hashes the sorted
candidate-path set on both engines (a count match alone can hide swapped or
duplicated candidates).

The no-hook fast path matters for honest numbers: `scanToPlanViaRust` only
streams NDJSON when `onEntry`/`onEntrySized`/`onProgress` are provided. With
no hooks the engine writes one plan JSON, which is what `clean`/`plan`/`apply`
and this bench exercise. The TUI path streams, so its timings include
per-candidate serialization.

## Interactive prompts

### Default `sweep` (clean)

After scan, the CLI prints a grouped plan and asks:

```text
Delete N selected items (~X)? [y/N]
```

- **Yes** → deletes selected candidates
- **No / Enter** → aborts with exit code `1`

Non-interactive / CI:

```bash
sweep /path/to/project --yes          # skip confirmation
sweep /path/to/project --dry-run      # scan + plan only, no delete
```

`apply --plan` uses the same confirmation unless `--yes` is passed.

### Manual testing in a real terminal

```bash
bun install
bun run dev -- /tmp/my-fixture-project          # prompts before delete
bun run dev -- /tmp/my-fixture-project --yes    # no prompt
bun run dev -- scan /tmp/my-fixture-project     # scan only, no delete prompt
```

Create a throwaway tree:

```bash
mkdir -p /tmp/sweep-manual/node_modules
bun run dev -- /tmp/sweep-manual
```

### Automated prompt tests

`tests/integration/cli.test.ts` pipes `n\n` on stdin and asserts exit code `1`
and that files were not deleted. Use `--yes` in other integration cases so
tests stay non-interactive.

## TUI (`sweep ui`)

Requires a real TTY. Integration tests assert it **refuses** to run when stdout
is not a TTY. Manual check:

```bash
bun run dev -- ui /path/to/project   # in an interactive terminal only
```

### Driving the TUI headlessly

`packages/ui` tests render the real `SweepApp` through OpenTUI's `testRender`.
Three harness gotchas have each cost a false alarm - know them before trusting
a weird frame:

- **`pressKey("down")` types the literal letters** `d`/`o`/`w`/`n` - which fire
  `o` (sort) and `w` (collapse all). Use `mockInput.pressArrow("down")` or the
  raw sequence `"\x1B[B"`. Same for `pressKey("space")` - send `" "`.
- **`Esc` needs a real-time wait** (~25ms). The input parser holds a bare ESC
  for `DEFAULT_TIMEOUT_MS` (20ms) to disambiguate from escape sequences, and
  the fake test clock never fires it. `await` a real `setTimeout` after
  `pressEscape`.
- **`flush()` waits for scheduler idle**, which can never settle if anything
  schedules a delayed render. `renderOnce()` drains React and paints - prefer
  it in settle loops.

Cursor keys skip group headers: a `down` from a header lands on the first
item. The footer context line is `✓ <kind> <size> <path>` for an item, or the
group summary (`<label> · N items · <size>`) when the cursor sits on a header -
`No matching artifacts.` only appears when the filtered list is genuinely
empty.

## CI split

| Workflow                        | When it runs                      | What it does                                                                                                      |
| ------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `.github/workflows/ci.yml`      | Every push/PR to `main`           | `fixtures:sync`, `turbo check`, `build`, `preflight`, and Rust                                                    |
| `.github/workflows/release.yml` | Push to `main` or manual dispatch | Changesets version PR or npm publish; native matrix required for an untagged version with no unapplied changesets |

To smoke-test the native engine matrix without publishing, run the **Native engine release**
workflow manually from GitHub Actions (`workflow_dispatch` on `native-engine-release.yml`).

Parity fixture trees (`node_modules/`, `dist/`, etc.) are gitignored globally; CI
materializes them with `bun run fixtures:sync` before engine tests run. Golden
`expected.plan.json` files must use stable candidate ids (`bun run fixtures:validate-goldens`);
regenerate with `bun run scripts/generate-parity-fixture.ts -- tests/fixtures/<name>`.

## Engine latency benchmark

Build the release binary, then compare the streaming APIs on generated small,
wide, dense and nested single-artifact fixtures:

```bash
bun run engine:build
bun run packages/core/benchmarks/engine-comparison.ts --samples 100 --warmups 3 --output /tmp/sweep-bench.json
```

`SWEEP_ENGINE_PATH` can pin a different binary. Runs alternate engine order,
assert candidate and byte parity in both sizing modes, and record raw samples plus p50/p95/p99
for completion, first discovery, first sized result, and a 5 ms event-loop
heartbeat. Results use a warm filesystem cache and include Rust process startup
and the native stream bridge. They exclude CLI startup, TUI rendering, apply,
cold-cache behavior and memory measurement; an empirical p99 from 100 local
samples is not a production latency guarantee. Use a quiet machine and report
the runtime, CPU, platform, binary and fixture shape with any published result.

Use `--scenarios fat,flat,wide --fat-files 100000` for scale qualification.
`fat` distributes files into groups of 64 inside one artifact; `flat` puts every
file directly in that artifact, where directory-level parallelism cannot help.
To measure the project filesystem rather than `/tmp` (which may be tmpfs):

```bash
mkdir -p target/benchmark-fixtures
bun run packages/core/benchmarks/engine-comparison.ts --scenarios fat,flat,wide --fat-files 20000 --fixture-parent target/benchmark-fixtures --samples 100 --warmups 3 --resource-samples 2 --output /tmp/sweep-large-bench.json
```

Linux records a separate `du -sb` reference for single-artifact scenarios and
asserts apparent-byte parity. `--resource-samples` defaults to zero and requires
Linux GNU `/usr/bin/time`; it runs separate fresh-process probes. Their maximum
RSS includes startup and is per-process high-water accounting, not aggregate
concurrent process memory or proof of no leaks. Temporary fixture creation and
removal are excluded from scan timing. A binary SHA-256 identifies the measured
release build. Runs with fewer than 100 samples are smoke/gate measurements;
the reported nearest-rank p99 can equal the maximum and is not a p99 estimate
with useful tail confidence.

## Seeded scenarios

`scripts/seed-fixture.ts` creates rich trees under `/tmp` for engine tests:

```bash
bun run scripts/seed-fixture.ts -- --scenario monorepo
```

[packages/test-fixtures/src/fixtures.ts](../packages/test-fixtures/src/fixtures.ts) wraps this for Bun tests; integration
`seed-script.test.ts` verifies the script end-to-end.

### Apply and remediation checks

`packages/core/src/engine.test.ts` exercises duplicate/nested IDs, pre-abort,
live native cancellation, closed initial control channels and changed-size
ceilings on disposable trees. Packaged-engine release CI runs these tests on
every native runner, including ARM64 and Windows. A configured workflow is not
a successful hosted result. The probe timeout, bounded history tail, private
rotation, Unicode globs and hard-link scopes have focused regressions too.

```bash
bun run packages/core/benchmarks/edge-parity.ts
bun run engine:build
bun run packages/core/benchmarks/apply-comparison.ts --samples 100 --fixture-parent target/sweep-test-tmp --output /tmp/sweep-apply.json
bun run packages/ui/benchmarks/state-pipeline.ts
```

Apply measurements include refreshed size guards, validation, native control
startup and deletion; fixture creation/removal is excluded. Seven samples
report exploratory medians/maxima, not qualified p99. UI state measurements
exclude terminal rendering. See [remediation evidence](../.plans/codebase-audit-2026-10-01/remediation.md).
The apply harness defaults to the release engine; `SWEEP_ENGINE_PATH` explicitly
overrides it. Create the ignored fixture-parent directory before running. The
[October 3 follow-up](../.plans/codebase-audit-2026-10-01/rust-followup-review.md)
records 100-sample scan and deletion results with executable hashes. Local
empirical p99 is not a production latency guarantee.

## Resource and standalone qualification

On Linux, use an owned fixture parent with enough space/inodes. `/tmp` quotas
can be smaller than statvfs reports. The harness cleans up only its own tree:

```bash
bun run engine:build
# Owned native deep-deletion fixtures: 256 levels, RLIMIT_NOFILE=32
python3 scripts/qualify-linux-deletion.py --output /tmp/sweep-deep-deletion.json
python3 scripts/resource-stress.py --files 100000 --repeats 5 --fixture-parent .plans --output /tmp/sweep-resources.json
# Opt-in: approximately 4 GiB of filesystem blocks and a million inodes
python3 scripts/resource-stress.py --files 1000000 --repeats 2 --fixture-parent .plans --output /tmp/sweep-million.json
# Large byte totals without allocating or reading 200 GiB of file contents:
python3 scripts/resource-stress.py --files 100000 --sparse-gib 200 --repeats 2 --fixture-parent .plans --output /tmp/sweep-200gib.json
# Optional existing-tree probe is read-only; the harness never cleans that tree:
python3 scripts/resource-stress.py --files 100 --existing-tree /absolute/projects/path --fixture-parent .plans --output /tmp/sweep-existing.json
bun run packages/core/benchmarks/engine-comparison.ts --scenarios small,wide,fat,flat --fat-files 20000 --fixture-parent .plans --samples 100 --warmups 3 --output /tmp/sweep-latency.json
```

The harness limits descriptors to 64, samples combined host/child RSS with a
512 MiB kill watchdog, repeats scans without forced GC, reads native streams
slowly, and verifies explicit quota failure. The watchdog is test tooling, not
a shipped memory cap. Tiny injected budget, cancellation, raw filename, deep
scope and large ID group regressions also run in `bun run check` / `rust:check`.

Deep Linux removal retains at most 16 directory iterators plus pinned root and
transient resolution handles; it meters one MiB of logical frame metadata.
Older iterators reopen through the candidate descriptor with ancestor identity,
symlink and mount checks. Resource sampling can miss short peaks; the OS-enforced
descriptor limit is the qualification bound.

Current combined qualification: [million entries, 200 GiB sparse totals and read-only Projects](../.plans/codebase-audit-2026-10-01/resource-200gib-and-projects.json).
The existing-tree scan runs after owned fixtures are removed, preventing fixture
contents from contaminating its totals.

Historical evidence: [100k resource runs](../.plans/codebase-audit-2026-10-01/resource-stress-100k.json),
[million-entry runs](../.plans/codebase-audit-2026-10-01/resource-stress-million.json),
[latency samples](../.plans/codebase-audit-2026-10-01/engine-results-resource-bounds.json).
The Bun JS measurement includes its Node enumeration worker startup/IPC.

Standalone builds require a release Rust engine built on the same platform:

```bash
bun run scripts/build-standalone.ts "" target/sweep-bytecode
bun run scripts/smoke-standalone.ts target/sweep-bytecode
bun run scripts/build-standalone.ts "" target/sweep-plain --no-bytecode
python3 scripts/bench-standalone.py --bytecode target/sweep-bytecode --plain target/sweep-plain --output /tmp/sweep-startup.json
```

The smoke scan empties PATH and checks candidate/byte parity. The startup
comparison alternates 30 process launches after three warmups, measuring
`--version` with the static UI import. It excludes native extraction and TTY
rendering. [Local bytecode evidence](../.plans/codebase-audit-2026-10-01/standalone-bytecode.json)
is an exploratory median/max comparison, not a portable speedup claim.

### Focused deletion in a real terminal

On Linux, the PTY smoke creates two disposable artifacts, inspects one, requests
its confirmation with `x`, verifies both still exist before `y`, and verifies
only the inspected artifact was removed. It never applies to an existing project.

```bash
bun run engine:build
python3 scripts/smoke-focused-ui.py
```

The inspect-ID and confirmation tests also run under OpenTUI's test renderer in
`bun run check`. The PTY result does not qualify Windows/macOS consoles.

## Public docs app

`bun run docs:dev` starts the private TanStack Start/Fumadocs workspace.
`bun run docs:check` checks its formatting, lint, tests, types and production
prerendering; `bun run check` also includes this workspace.
`bun run --cwd apps/docs smoke` validates all prerendered/SSR content, mapped
Markdown links, search, 404s, benchmark JSON and SEO against the built server.
Run the smoke after `bun run docs:build`. Repeat with a test `DOCS_SITE_URL`
build to qualify canonicals, public robots and sitemap; leave it unset for
previews. A local HTTP smoke does not verify keyboard/mobile rendering.

Docs build/dev commands need Node 22.12+ and root Turbo commands need Cargo for
workspace discovery. Website builds are excluded from CLI publication filters.
See [the app guide](../apps/docs/README.md) for hosting and styling boundaries.

Apply output and interruption: `python3 scripts/smoke-apply-pipe.py` runs the
Node-hosted CLI bundle; pass a compiled path to qualify standalone. Progress
is read from stderr. One scenario closes stdout after first-removal progress
and requires exit 4 for a lost final result, even if deletion finishes. Another
sends SIGINT, requires exit 1 and remaining work, and checks history against
disk. Both preserve an unselected sentinel. The Linux CI job runs this probe;
it remains a small synthetic qualification, not a large-storage benchmark.

### Rust follow-up review

`bun run rust:check` covers filename collisions, cancelled sizing refunds,
replacement identities, frozen alias coverage and direct native SIGINT/SIGTERM
outcome partitions. To lint test code as well as library code, run
`cargo clippy --workspace --all-targets --locked -- -D warnings`. The macOS/Windows
CI legs now run that command before their native tests.

Linux can check stable Windows APIs without claiming Windows execution:

```bash
rustup target add x86_64-pc-windows-gnu
cargo clippy --workspace --all-targets --target x86_64-pc-windows-gnu --locked -- -D warnings
```

The [Rust follow-up review](../.plans/codebase-audit-2026-10-01/rust-followup-review.md)
records remaining destructive-operation gates and fresh benchmark commands.

## Installed packages, mounts and long sessions

The read-only compact-index experiment has a separate qualification command:

```sh
bun run engine:build
bun run packages/ui/benchmarks/native-index.ts --binary target/release/sweep-engine --output /tmp/sweep-index.json
```

It compares 600 bounded discovery-order page queries at 5k/50k/100k synthetic
records with the JS filter through the bounded page owner and validated host adapter. Normal paths at
100k hit the saved-plan retained budget; a separate compact-path fixture fits.
Three additional 50k generations check selection, explicit export, synthetic
outcome retirement, remaining-queue export, child reaping and descriptor cleanup.
Scope totals are checked against reference paths. Global clear/queue/clear actions
check hidden-row counts, bytes and partial markers without exporting candidates or
whole-queue ID batches. Their recorded timings are individual observations.
Retirement changes review metadata only; these reports do not delete files.
Reports record refusals, binary hash, compiler, transport
sizes, retained logical charges and native process RSS. The host keeps a reference
snapshot, so this does not measure total TUI memory, real scanning or deletion.
The experiment is not wired into the production UI. See the
[compact-index integration gate](../.plans/compact-discovery-2026-10-08.md).
The [paged-review checkpoint](../.plans/paged-review-2026-10-12.md) records cached
active/queued aggregates, single-item scope and interrupted-report qualification.
The [scoped-review checkpoint](../.plans/scoped-review-2026-10-12.md) adds verified
scope totals and atomic bulk queue changes, including root-only scope semantics.

```sh
bun run build
bun run engine:build
bun run scripts/smoke-package.ts
python3 scripts/qualify-linux-mounts.py
bun run packages/ui/benchmarks/long-session.ts
# Linux lower-spec qualification; choose a CPU from /proc/self/status.
taskset -c 0 python3 scripts/resource-stress.py --files 20000 --repeats 10 --fds 32 --rss-mb 192 --sparse-gib 200 --fixture-parent target/benchmark-fixtures --output target/low-spec.json
```

The package smoke packs and installs the local CLI/native tarballs offline into
an owned temporary directory, resolves the installed native package without an
engine-path override, and runs both engines' scan/save/apply. It restores the
source native manifest and deletes its own fixture. This is headless proof,
not OpenTUI peer installation, hosted registry installation or real TTY proof.
Fresh CI runners use `bun run scripts/smoke-package.ts --online` to fetch public
dependencies; local runs keep the offline default. Rust qualification uses the
exact version in `rust-toolchain.toml`, currently 1.99.0. The standalone smoke
also loads the embedded UI module and checks its version with an empty PATH.
The Linux mount harness launches its own private user/mount namespace and tests
actual nested same-device bind mounts; refusal to create that namespace is a
qualification failure, not a passing skip. Mounts and sentinels are all owned
fixtures. The 30-cycle UI harness uses 10k synthetic candidates and no forced GC;
it measures state/cache lifecycle, excluding terminal rendering and real scans.
The resource harness records CPU affinity and samples descendants spawned by
any runtime thread. Its RSS watchdog terminates only its owned process group;
it is qualification tooling, not a production RAM limiter.

### Read-only terminal review preview

```sh
bun run packages/ui/benchmarks/review-preview.tsx
```

F1–F5 switch Demo, Worst, Empty, One and Huge data. Huge has 10,000 rows;
Worst includes mixed risk, long Unicode paths and synthetic 600 GiB estimates.
The harness creates no files and connects to no apply engine. Confirming its
dry run returns to the preview. Use `i` to inspect, `m` to pause activity and
`q` to quit.

`packages/ui/src/review-stress.test.tsx` checks the native rendered output at
30, 40, 72, 120 and 180 columns, including narrow inspection and a clickable
stop control. `motion.test.tsx` checks interval cleanup. `theme.test.ts`
checks text, focus and selection contrast in dark, light and neutral modes.
These checks qualify rendering and input; synthetic byte labels do not qualify
large filesystem scans or deletion.

### Rendered UI latency

```sh
bun run packages/ui/benchmarks/render-session.tsx --candidates 5000 --cycles 5 --samples 100

# A folder per artifact exercises sidebar breadth rather than 100 shared folders.
bun run packages/ui/benchmarks/render-session.tsx --candidates 50000 --scopes 50000 --cycles 3 --samples 100
```

This harness paints real OpenTUI native in-memory frames and records first-frame
time, input-to-paint p50/p95/p99 and sampled memory across repeated sessions.
It uses synthetic candidates and no forced GC; it does not scan, delete, measure
a physical terminal or establish a hard RSS ceiling. The apply lifecycle tests
use the production `exitOnCtrlC: false` setting so cancellation leaves the screen
alive, and cover same-drain confirm/dismiss, trash mode and stop requests.

For live delivery and sizing updates through the actual app hooks:

```sh
bun run packages/ui/benchmarks/stream-render.tsx --candidates 10000
bun run packages/ui/benchmarks/stream-render.tsx --candidates 25000
bun run packages/ui/benchmarks/stream-render.tsx --candidates 100000
bun run packages/ui/benchmarks/stream-render.tsx --candidates 5000 --width 70
# Diagnostic comparison only; the app always awaits commits.
bun run packages/ui/benchmarks/stream-render.tsx --candidates 10000 --event-loop-only
```

This synthetic producer paints native in-memory frames with production React
scheduling, reports outstanding commit receipts, sampled RSS and input latency,
and stops at two minutes or a sampled 1 GiB RSS limit. It does not enumerate a
real filesystem or qualify physical terminal transport. Its input samples are
sparse observations, not a release p99 guarantee. Do not raise application
resource limits based on this probe alone.

To check that a search with no match stays readable while a real terminal
shrinks, run `bun run build` and then `python3 scripts/smoke-small-ui.py`. It
owns its temporary tree and removes nothing.

For focused deletion through a Linux pseudo-terminal after `bun run build` and
`bun run engine:build`:

```sh
python3 scripts/smoke-focused-ui.py
```

This test owns its temporary tree and config directory. It inspects one artifact,
confirms that exact path, preserves the other queued artifact, and checks that
quitting after the trusted report delivers a success summary and exit 0. Linux
CI runs it too; a PTY is not physical terminal or non-Linux qualification.

The Linux CI job runs the 5k live-delivery probe and fails on React update-depth
warnings, stalled delivery, missing final reconciliation or its resource guard.
Reported timings are observations, not a portable latency threshold. The
[incremental-index qualification](../.plans/incremental-live-indexes-2026-10-08.md)
records the larger local runs and their remaining memory limits.

### Recorded fat/wide engine comparison

```sh
bun run engine:build
bun run packages/core/benchmarks/engine-comparison.ts --samples 100 --warmups 3 --scenarios wide,fat --fat-files 20000 --resource-samples 1 --output /tmp/sweep-fat-wide.json
```

The [October 7 evidence](benchmarks/fat-wide-2026-10-07.json) records 100 warm
samples per engine, exactness and shape, with the native binary SHA-256. Its
fixtures lived on tmpfs; this is evidence of record, not a portable CI latency
gate or allocated 200–600 GiB workload qualification. `du` is benchmark context,
not an active scanner backend. The [50k rendered UI probe](benchmarks/ui-render-50k-2026-10-07.json)
measures navigation/painting across three synthetic sessions; live streaming,
filtering and expanded large sidebars require separate qualification.

Linux active-apply terminal-close qualification uses owned temporary artifacts:

```sh
python3 scripts/smoke-active-ui.py --exit-signal SIGHUP
python3 scripts/smoke-active-ui.py --exit-signal SIGTERM
```

The script observes removal before signaling the host, then checks the committed
journal, outcome counts, exit status, untouched queued sibling and alternate-screen
restoration. A completed candidate may race cancellation; the journal, disk and
exit must agree either way. CI runs both probes. They do not qualify blocked
filesystem syscalls or prove latency on low-end hardware.

OpenTUI render tests inject a view failure during and after apply. The session
owner must preserve host-validated receipts after the component unmounts, drain
active cancellation and report a view failure separately from unknown disk state.
Platform unit tests also check leaf and interior directory links (Windows
junctions), preserving contents outside the reviewed root. This coverage does not
qualify attached volumes or concurrent mount/path replacement.
