---
"@kitsunekode/sweep": patch
---

Harden project activity root resolution and directory walk validation:

- Treat artifacts directly under `$HOME` with no project marker below home (e.g. `~/node_modules`) as loose artifacts without a `projectRoot` rather than adopting or walking `$HOME` as a project row.
- Validate resolved `.git` `gitdir:` targets as accessible directories before reading git activity signals, marking unreadable or dangling targets as `unknown`.
- Revalidate queued child directories (`lstatSync` plus `dev`/`ino` match) immediately before `opendirSync` during the project activity walk, marking races/swapped symlinks incomplete.
