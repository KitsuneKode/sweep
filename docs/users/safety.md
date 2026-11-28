---
title: Safety, trash and interruption
description: Understand what Sweep checks and where recovery has limits.
---

Sweep treats a match as a candidate for review. Generated names are useful hints,
not proof that every file inside them is disposable. Verify custom names, stop
active builds and keep backups of work you cannot recreate.

## Checks before cleanup

Sweep protects filesystem roots and VCS internals, validates candidate paths and
entry types, rejects blocked selections, deduplicates overlapping candidates and
refreshes sizes at apply. Normal size ceilings require complete refreshed sizing.
Changing a plan's numbers cannot authorize unchecked path traversal.

New scans record the filesystem identity of the root and each artifact. If a
directory or file has been replaced since scanning, apply refuses the changed
entry. Replacing the root refuses the whole apply. Older saved plans without
these snapshots remain inspectable; scan again to create an applicable plan.
These identifiers detect replacement, not every content change inside the same
directory. Preview totals remain estimates, and plans are not authenticated
proof of who created them: review the target and selected paths.

A failed discovery or resource limit does not produce a usable complete plan.
The UI blocks apply and export for that scan generation, including after you
close the error dialog.

These checks reduce risk but do not eliminate every concurrent filesystem race.
Native Linux removal uses directory descriptors and kernel resolution
restrictions to refuse symlinked ancestors and mount crossings, including bind
mounts. It requires `openat2` support and retains at most 16 directory handles
and 1 MiB of traversal-frame metadata. Deep traversal reopens ancestors through
the pinned root and rechecks their identities. A refusal during removal may
leave a partially removed artifact. JS checks the Linux mount table for mounts
inside a candidate and boundaries crossed below the chosen scan root. A mounted
workspace can be chosen explicitly as that root. JS still uses pathname
operations, so this is a preflight snapshot,
not atomic containment. Other platforms retain their existing removal paths and
need actual runtime qualification. A leaf name or contents can still change
near an unlink syscall. Avoid cleaning trees whose paths or mounts are being
actively replaced. Do not run as administrator merely
to bypass a refusal.

## What is never removed

Some things are not Sweep's to remove, whatever a pattern or flag says. They
appear in a scan as **blocked** and cannot be selected:

- **Files tracked by a discoverable git repository.** Sweep protects files
  tracked by any repository whose `.git` is at or above the candidate path
  (including committed symlinks named like an artifact) and detects repositories
  inside a candidate. When `git` is available, Sweep verifies each enclosing
  repository's root with `git rev-parse --show-toplevel` and lists tracked paths
  once via a sanitized `git ls-files -z --cached --full-name` invocation
  (`core.fsmonitor` disabled and inherited `GIT_*` overrides cleared), matching
  candidates locally with that repository's `core.ignorecase` and
  `core.precomposeunicode` (or macOS NFC/NFD) folding rules. A valid repository
  with a deleted index matches `git`, while any toplevel mismatch, error, or
  timeout marks those items `dangerous` (`tracked-status-unknown`). When `git`
  is unavailable, Sweep uses the native index reader only if the repository
  validates (gitdir, regular config + `extensions.objectFormat`, regular `HEAD`,
  and verified index checksum for that hash format) with a non-empty index; any
  validation failure, empty native result, or missing check marks items
  `tracked-status-unknown`, never pre-selected, and refused again just before
  removal regardless of flags or tier. A detached work tree configured only
  through a bare repository's `core.worktree` or `GIT_DIR`/`GIT_WORK_TREE` in
  the environment has no `.git` entry in the tree and is not detected.
- **Candidates containing a git repository.** Any directory candidate that
  contains a `.git` entry at or below it (checked by a bounded,
  non-symlink-following walk; hitting the bound marks the candidate
  `tracked-status-unknown`) becomes at least `dangerous` with reason
  `contains-git-repository`. It is never pre-selected and is refused at apply
  (`contains_git_repository`) unless explicitly selected one at a time in the
  interactive UI (and stays `blocked` if its own or an enclosing repository
  tracks files inside it).
- **Project files**: `src`, `.sweeprc`, `.env` and `.env.*`, and manifests and
  lockfiles such as `package.json`, `Cargo.toml`, `go.mod` and `pyproject.toml`.
  A repository's own `.sweeprc` can add patterns, but it cannot make these
  removable.
- **Version-control internals** (`.git`, `.hg`, `.jj`, ...) and protected roots.
  Sweep refuses to scan filesystem roots, your home folder directly, and
  operating-system trees: anything under `/etc`, `/sys`, `/proc`, `/dev`
  (except `/dev/shm`), `/boot`, `/bin`, `/sbin`, `/lib`, `/lib64` (plus
  `/private/etc` on macOS) or `C:\Windows` (on any Windows drive, including
  `\\?\` verbatim paths) is refused as a scan target. `/run`, `/usr`, and `/var`
  themselves are refused, while directories beneath them such as
  `/run/media/<user>/<drive>`, `/run/user/<uid>/gvfs`, `/var/www`, `/var/tmp`,
  and `/usr/local/src` remain scannable.

## Dangerous items need consent by name

Dangerous items (custom and opt-in patterns, names that can hold authored files,
and matches inside tool or system folders) are never pre-selected.
Interactively, they are listed by path before you confirm. An unattended run
(`--yes`) refuses them unless you also pass `--allow-dangerous`; it still prints
each path before removing it.

Matches inside POSIX operating-system trees (except `/dev/shm`), system installs
(such as `/usr`, `/opt`, `/home/linuxbrew/.linuxbrew`, `Windows`, `Program
Files`; Unix OS root names do not demote Windows drive paths such as `C:\dev`),
or personal tool, editor, agent, and package-manager homes under your home
folder (including `~/.bun`, `~/.cargo`, `~/.npm-global`, `~/.asdf`, `~/.mise`,
`~/.conda`, `~/miniconda3`, `~/anaconda3`, `~/go/pkg`, `~/scoop`, `~/snap`,
`~/.var/app`, `~/.vscode-insiders`, `~/.vscode-oss`, `~/.windsurf`, `~/.claude`,
`~/.codex`, `~/.t3/userdata`, `~/.cache`, `~/Applications`, `~/Library`, and
`~/AppData`) are marked **dangerous** (`tool-home`) instead of safe so global
installs and editor runtimes are never queued by default. Real project spaces
such as `~/go/src`, `~/.t3/worktrees`, and `~/.codex/worktrees` stay cleanable
by default. On macOS, a folder ending in `.app` is treated as an app bundle only
when it contains `Contents/Info.plist`; outside macOS, or without
`Contents/Info.plist`, a project folder named `example.app` is treated as an
ordinary project folder.

Candidates inside cloud-synced folders (`~/Dropbox`, `~/OneDrive`,
`~/OneDrive - <Org>`, `~/Google Drive`, `~/My Drive`, and macOS
`~/Library/CloudStorage/*`) keep their normal tier and selection and carry a
non-blocking `cloud-sync` notice in scan output, because removing build output
inside a synced folder can trigger a large sync.

To clean a project that legitimately lives under a tool home, either select that
entry explicitly in `sweep ui` (a single explicit selection) or pass
`--include-dangerous` (with `--allow-dangerous` when combined with `-y`):

```sh
sweep --dry-run --select all --include-dangerous   # look first
sweep --select all --include-dangerous -y --allow-dangerous
```

## Delete versus trash

Permanent deletion removes the selected entry and, for a directory, its contents.
Trash moves selected artifacts into a
`.sweep-trash-*` directory under the scan target. This is a local holding directory,
not the desktop recycle bin, and it does not free the occupied storage yet.

To recover, inspect the trash contents and move the desired artifact back manually.
On Windows, each reserved trash slot contains a `payload` file or directory;
restore that payload to the original artifact location.
Check its original location first: do not overwrite a newly recreated directory.
There is no documented automatic `undo` command. Remove trash only after you have
verified the recovered project and no longer need those contents.

## Symbolic links

When the selected artifact is a symbolic link, Sweep removes or moves the link
itself. It does not traverse or remove the linked directory. A tiny `node_modules`
or `target` row may therefore represent a link to a much larger directory.
Inspect the entry type before confirming; the displayed bytes describe the link,
not the contents at its destination.

Builds, package installs and fixture-generation commands can recreate an entry
after a successful removal. A rescan describes the filesystem at that time; it
does not mean an earlier removal failed. Compare the full path and final outcome
before retrying.

## Ctrl-C during apply

Sweep requests cooperative cancellation: stop admitting new candidates, allow
the current operation to settle and report outcomes. Cancellation does not roll
back deletions. Reports distinguish deleted, failed, covered by a parent deletion,
and unattempted selections. Keep the final report before retrying.

A failed recursive removal may already have removed some files inside that
artifact. A failed outcome is not a rollback, and an unattempted nested selection
is not proof that its contents survived a failed parent operation. Inspect or
re-scan the tree before retrying.

If a native engine stops responding, the host's watchdog may terminate it and
report an unknown outcome. An OS crash, forced kill or power loss may also prevent
a final receipt. Re-scan the actual tree before deciding what remains; do not
blindly retry an old plan as if no deletion happened.

## Sizes and disk space

Displayed bytes distinguish **apparent size** (`estimatedBytes`) from
**unique-inode bytes** (`uniqueBytes` per candidate and `uniqueTotalBytes`
across the scan). Package managers such as pnpm and Bun hardlink files from a
global content-addressable store into each `node_modules` directory; deleting
those `node_modules` directories removes only their directory links while the
global store still holds the underlying inodes. Sweep deduplicates multi-link
inodes by `(dev, ino)` using bounded memory tracking (matching across the JS
and Rust engines) and excludes hardlinks whose link count exceeds links found
inside the scanned candidates. When shared hardlinks reduce what removal can
free, plan reports, `sweep status`, and `sweep ui` totals show `about X freed`
alongside the apparent size so reclaimed space is not overstated.

When bounded hardlink tracking hits its identity or memory cap (for example
under `--resource-profile low-memory` on very large hardlink stores) or a
candidate containing shared hardlinks cannot be fully sized, Sweep marks the
plan and status summary with `uniqueBytesPartial: true` and human/TUI surfaces
fall back to the apparent total with a `shared hardlinks not fully counted`
qualifier instead of displaying a silently understated freed figure.

Copy-on-write **reflinks / clones** (such as APFS clones on macOS or Btrfs/XFS
reflinks on Linux) cannot be detected cheaply from file metadata (`lstat`
reports `nlink = 1` and distinct inodes even when extents are shared on disk),
so Sweep cannot discount reflinked files before deletion. Sparse files,
reflinks, filesystem compression, snapshots, and concurrent changes can still
make physical storage reclaimed differ substantially. History reports estimated
removed or moved bytes, not a measured before/after free-space guarantee.

## Interrupted-process journals

CLI apply records a schema-versioned durable intent in the private config
directory before removal starts, then writes one exact physical outcome —
`removed`, `failed`, `unattempted` or `trash` — for every admitted candidate.
Outcomes are fsynced before exactly one terminal receipt is written and fsynced,
and a commit record follows only after that sync succeeds. A receipt without its
commit, or a journal the apply lock still references, never reads as complete.
The receipt records whether the session stopped early. A selection inside a
failed recursive removal is `failed`, never `unattempted`, and a selection
covered by its parent's removal stays `covered` rather than certified removed.
A trash move whose directories cannot be synced is reported failed, and its
journal keeps the destination with an `unknown` outcome. Inspect a journal with
`sweep recover --journal /absolute/path/to/journal.jsonl` (or `--json`). The
command reads receipts; it never restores, unlocks or retries deletion. An
incomplete armed journal reports unknown outcomes. Unknown is a recovery state
when no valid terminal receipt exists, never a success outcome. Unknown schemas,
unknown records, torn JSON and records after a receipt fail closed. Unresolved
locks and protected incomplete evidence are never removed automatically.

Journal retention is bounded and runs only while holding the apply lock. Sweep
may prune only healthy, committed, unreferenced journals that only you can write,
by count, age and aggregate size; `sweep doctor` reports
incomplete, torn, invalid, unsupported, unreadable and stale journal states
without mutating them. An unresolved apply lock blocks another CLI apply using
that config directory, because a detached engine may still be active. This
cooperative lock does not stop external filesystem writers or callers invoking
the core engine API directly.

A size-ceiling refusal or a lock conflict before removal preserves the TUI scan
and queue. A fresh-size refusal commits an all-unattempted journal; an early
estimate refusal creates no apply journal. Missing or inconsistent final reports
still block another apply until rescan. `doctor --json` reports held apply locks,
and recovery cross-references the journal with its recorded host PID. Neither
command automatically unlocks a crashed session.

Pause builds, package installs and sync tools inside artifacts being removed.
Candidate and ancestor identities are rechecked; interior contents are not a
frozen snapshot. Newly created files may be removed by the active directory walk.
The per-config lock serializes Sweep CLI sessions sharing that config directory;
other users, config directories, native-only invocations and external tools do
not participate. Advisory locks cannot stop arbitrary filesystem writers.

Trash slot identities are checked again before a move. Pathname checks on
Windows/JS still have a check-to-syscall race; they are not a descriptor-pinned
transaction against a hostile writer. Do not use shared writable trash roots.
