---
title: Compare sweep with npkill, kondo, and disk analyzers
seoTitle: "sweep compared with npkill, kondo, dust, and gdu"
description: Compare sweep with npkill, kondo, dust, gdu, and rm -rf for cleaning node_modules, Rust target folders, and build artifacts safely.
---

sweep is for cleaning build output across many projects after you review each artifact. It scans first, shows what can come back and what it costs to rebuild, refuses protected paths, and reports what happened. Other tools fit nearby jobs: npkill is strongest for interactive cleanup with profiles, kondo covers many project ecosystems, and disk analyzers such as dust and gdu explain where space went without understanding project cleanup risk.

## Feature and safety matrix

| Tool        | Main job                                                    | Project artifact awareness                                   | Review before deletion                               | Machine-readable automation                     | Scope                      |
| ----------- | ----------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------- | ----------------------------------------------- | -------------------------- |
| sweep       | Find and clean project build output                         | Artifact catalog, rebuild-cost classes, idle project signals | Explicit queue, plan dry run, guarded apply, receipt | Scan, inspect, apply, and widget JSON contracts | Linux, macOS, Windows      |
| npkill      | Find and remove development directories with profiles       | Built-in and custom profiles for development targets         | Interactive TUI; dry-run support                     | JSON output and opt-in deletion flags           | Cross-platform npm package |
| kondo       | Clean dependency and build folders from recognized projects | More than twenty project types                               | Interactive prompt; dry-run support                  | Primarily an interactive CLI workflow           | CLI and GUI distributions  |
| dust or gdu | Analyze disk usage                                          | No project cleanup policy                                    | No deletion review model for artifacts               | Useful output for analysis                      | General disk analysis      |
| `rm -rf`    | Remove a path immediately                                   | None                                                         | None                                                 | Shell scripting, with no cleanup guardrails     | Whatever path you type     |

## When to choose sweep

Choose sweep when the question is not just "what is large?" but "which generated outputs can I remove safely, and what will it cost to get them back?" sweep separates cache-like output, dependency folders that reinstall from a lockfile, build output that needs another compile, and custom patterns that need a human check.

Choose sweep when a coding agent or CI job needs evidence. A scan can write a JSON plan, inspect can validate it, apply can run as a dry run, and the real apply reports completed, failed, and unattempted items. The same safety contract is exposed for interactive review and structured consumers.

Choose sweep when you work across a monorepo or a tree of finished worktrees. Idle-project filtering and finished-worktree awareness are aimed at that cleanup job.

## When another tool fits better

Use npkill if its profile model and interactive interface match how you already clean development directories. It has expanded beyond its original node_modules focus and supports custom profiles, JSON output, and dry runs.

Use kondo if you need its broader project-type coverage or prefer its prompt-oriented interface. Its own documentation warns that it is essentially `rm -rf` with a prompt, so read its current safety notes before using automatic modes.

Use dust or gdu when you need a general disk usage analyzer rather than a cleanup tool. They are better answers for "which directory is large?" They do not encode sweep's project artifact policy.

Use `rm -rf` only for a path you have already identified and verified yourself. It has no scan provenance, no artifact classification, no protected-project model, and no receipt.

## A safe evaluation workflow

Run read-only scans before comparing deletion behavior:

```sh
bunx @kitsunekode/sweep --dry-run .
npx npkill --dry-run
kondo --dry-run .
```

Compare what each tool selected, what it refused, and how clearly it explained the outcome. Do not judge safety by speed claims or screenshots; judge it by whether you can predict the exact paths before deletion and verify the exact result afterward.
