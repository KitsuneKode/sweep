---
"@kitsunekode/sweep": patch
---

Emit final selection metadata in `sweep scan --json-stream` and distinguish `blocked` items in the `apply --plan` confirmation prompt:

- Include `selectedCount` and `selectedCandidateIds` on `scan_completed.summary` so streaming consumers get the exact final selection resolved under `--idle`, `--select`, and `--include-dangerous`.
- Count `blocked` items separately from `dangerous` in `formatConfirmPlanPrompt` (`N dangerous, M blocked (will be refused)`) so the prompt count matches the consent list.
