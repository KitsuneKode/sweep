---
title: Terminal UI
seoTitle: "sweep terminal UI: projects, full view, and keys"
description: Review projects or folders, queue artifacts explicitly, and confirm every removal.
---

Open the UI in an interactive terminal:

```sh
sweep ui .
```

`sweep ui` opens in **Projects view**. The queue starts empty. Nothing is
removed until you queue artifacts, open the review, and confirm it. To open the
lower-level folder interface directly, run `sweep ui --view full` or press `b`
during a session.

## Projects view

Projects view answers the common question first: which projects have build
output you no longer need? Each row is one project, normally a git work tree or
the nearest folder with a project manifest. Rows are grouped as **Finished
worktrees**, **Idle 30+ days**, **Worked on recently**, and **No activity
found**, largest first.

The header reports reclaimable output, how much of it is in idle projects, and
how much you have queued. Unknown activity is shown as `?`; those projects are
never queued by the idle-project shortcut.

Linked git worktrees use the repository name with a state suffix such as
`app · merged`, `app · worktree`, or `app · branch missing`. A clean worktree
whose commits are proven merged into the verified default branch, and that has
not been touched for a day, appears under **Finished worktrees**. A missing
tracking branch is a prompt to check git; it is not treated as finished. sweep
still removes only build output. It never removes the worktree or branch.

Open a project with Enter to review its artifacts by path. Space on a project
queues its safe and caution artifacts; Space on an artifact queues only that
artifact. Queued does not mean deleted.

### Projects view keys

| Key                | Action                                                    |
| ------------------ | --------------------------------------------------------- |
| Up / Down, `j`/`k` | Move the cursor; the wheel also moves it                  |
| Enter or `l`       | Open a project; on an artifact, open details              |
| `h` or Esc         | Close the project or unwind one layer                     |
| Space              | Queue or unqueue the project or artifact                  |
| `a`                | Queue every removable artifact visible in Projects view   |
| `i`                | Queue safe artifacts in projects idle for 30 days or more |
| `u`                | Clear the queue                                           |
| `x` or `d`         | Review removal of only the focused project or artifact    |
| `c`                | Review the whole queue                                    |
| `/`                | Search projects                                           |
| `b`                | Switch to Full view                                       |
| `t`                | Cycle dark, light, and auto themes                        |
| `q`                | Quit                                                      |

In a removal review, `y` removes permanently, `t` uses trash when available,
and Esc cancels. A review always names the deletion mode and the paths it will
operate on.

## Full view

Full view is the detailed folder interface. The left pane narrows the current
scope; the right pane lists matched artifacts. Results appear while scanning,
then exact sizes fill in. A checked box means queued, not deleted.

Risk and queue state are separate. `✓` means safe, `!` caution, `✗` dangerous,
and `⊘` blocked. A size prefixed with `~` is cached, incomplete, or approximate.
An incomplete scan cannot apply or export a cleanup plan.

The sidebar separates item count from bytes. `535 of 3,192 items queued` can
also be `99% of bytes` when a few large artifacts contain most of the measured
data. During scanning, the meter describes sizing progress; discovery can still
continue. Filters narrow what you see, but they do not remove hidden items from
an existing queue.

### Full view movement and queue keys

| Key                                | Action                                            |
| ---------------------------------- | ------------------------------------------------- |
| Up / Down, `j`/`k`                 | Move the artifact cursor                          |
| Home / End, `g` / `G`              | First or last row                                 |
| PageUp / PageDown, Ctrl+U / Ctrl+D | Page up or down                                   |
| Left / Right, `h` / `l`            | Fold or open a group                              |
| `w` / `e`                          | Collapse or expand all groups                     |
| Space                              | Queue or unqueue the focused artifact             |
| `v`                                | Start a visual range; Space queues the range      |
| `a` / `s`                          | Queue all removable / safe artifacts              |
| `u` / `U`                          | Clear the entire queue / only visible queued rows |
| `x` or `d`                         | Review removal of only the focused artifact       |
| `c` or Ctrl+Enter                  | Review the whole queue                            |

Single-artifact removal is explicit. The dialog says how many other artifacts
remain queued, and the result says how many remain afterward. Enter in a review
shows a reminder; it does not confirm destruction.

### Full view filtering and browsing keys

| Key             | Action                                               |
| --------------- | ---------------------------------------------------- |
| `/`             | Filter the list                                      |
| Tab / Shift+Tab | Move pane focus                                      |
| `1` through `4` | Filter by risk tier                                  |
| `f`             | Filter by risk, kind, size, or age                   |
| `o`             | Sort by size, name, or age                           |
| Enter or `i`    | Open artifact details                                |
| Ctrl+K or F2    | Search actions and settings                          |
| Ctrl+O          | Switch folder                                        |
| `b`             | Return to Projects view                              |
| Backspace       | Go up one folder                                     |
| `y`             | Copy the focused path where the terminal supports it |
| `S`             | Save the queue as a plan                             |
| `p`             | Open the pattern catalog                             |

Use `/` with filters such as `kind:node_modules`, `risk:safe`, `>100MiB`,
`older:30d`, `is:dir`, or `!term`. To review large artifacts first without
hiding small ones permanently, sort by size instead.

## Pattern editor

Press `p` in Full view to edit the active pattern catalog. Space toggles a
pattern, `/` filters the catalog, `a` adds a custom pattern, `d` removes a
custom pattern, and `r` rescans with the current set. `w` or `W` starts the
save flow. If a `.sweeprc` already exists, sweep asks you to review the file
before writing and refuses the save if it changes during review. Pattern edits
change discovery; they never queue or remove anything by themselves.

## Review and apply

The review dialog is the destructive boundary. Check the target root, every
queued path, the deletion mode, and the size estimate before continuing. Choose
`y` only when those paths are the ones you intended. Choose `t` to use
target-local trash when that mode is available.

While applying, sweep shows preparation, completed artifact operations, elapsed
time, and the active path. A large directory can remain at `0 of 1` completed
artifacts while work continues inside it. Supported native Linux engines also
show successful entries removed inside that artifact. That count is not a byte
percentage or a promise of physical space reclaimed.

Press `m` to pause or resume activity animation. Counting, elapsed time, and
cancellation continue either way. Press Ctrl+C or the stop control to request
cancellation. Completed deletions are not undone, and a writer active during
cleanup can leave an artifact partially removed. Close build processes before
confirming.

## Switching folders

Ctrl+O opens **switch folder** without leaving the session. It lists the parent
folder, folders you cleaned before, projects inside the current folder, and
projects beside it. Type to fuzzy-match, or type a path such as `~/code` or
`../api`. Enter rescans there.

The new folder goes through the same root and readability checks as
`sweep ui <path>`, and its own `.sweeprc` applies. The queue starts empty;
nothing queued in the previous folder follows you. Switching waits while an
apply is running. Recent folders come from the cleanup history sweep already
keeps; the switcher stores no additional history.

## Cached sizes

After a completed scan, the UI keeps measured artifact sizes in
`size-cache.json` under the sweep configuration directory. The file uses
owner-only permissions and contains artifact paths, filesystem identities, and
byte counts. The next scan shows matching sizes immediately with `~`, then
replaces them as fresh measurements arrive. A cache entry is used only for the
same filesystem object. CLI scans and removal always measure fresh. Delete the
file to clear the cache.

## Theme, color, and motion

There are three themes:

- **auto** follows the terminal background and preserves terminal transparency.
- **dark** and **light** use sweep's own solid canvas.

Pass `--theme dark`, `--theme light`, or `--theme auto`, set `SWEEP_THEME`, or
press `t` in the UI. The flag wins for that session. A nonempty `NO_COLOR`
uses neutral colors; symbols and labels still carry risk, focus, and queue
state.

Theme, sort, and animation preferences are saved on normal session exit in
`ui-preferences.json` under the sweep configuration directory. Paths,
selections, filters, and deletion modes are not saved there. Invalid or unsafe
preference files use defaults.

To start with loader animation paused:

```sh
SWEEP_REDUCED_MOTION=1 sweep ui .
```

PowerShell uses `$env:SWEEP_REDUCED_MOTION = '1'` before starting the UI.

Mouse wheel input moves the cursor, and the scrollbar supports seeking. Text
inputs keep their editing chords. Modified letters do not trigger plain-letter
actions: Ctrl+S does not save a plan and Ctrl+Y does not confirm removal.

## If the scan or apply fails

A scan error stays in the UI with the reason. Correct the path, permission, or
configuration problem and rescan. If an apply fails, failed artifacts remain
visible with their reasons; completed artifacts are reported as completed. Do
not repeatedly confirm in the hope that a partial removal will finish. Inspect
the failure, close writers, and review the remaining queue again.

For the safety rules behind risk tiers, protected paths, trash, interruption,
and recovery, read [Safety and trash](safety.md). For saved plans and scripted
review, read [Automation](automation.md).
