---
"@kitsunekode/sweep": patch
---

Align `sweep status` subtotals and idle duration reporting:

- Report `idle.days` in `sweep status --json` as fractional days (for example `0.5` for `--idle 12h`) instead of rounding sub-day windows up to `1`, and mark `idle.days` deprecated in favor of `windowMs` and `windowLabel`.
- Propagate `bytesPartial` (`~` qualifier) to partial `idle`, `finishedWorktrees`, `branchMissingWorktrees`, guarded total, kind, and project subtotals instead of showing exact figures beneath a partial headline.
- Document in `StatusSummary` and `docs/users/commands.md` that `branchMissingWorktrees` and `idle` overlap for old `upstream_gone` worktrees.
