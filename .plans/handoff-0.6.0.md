# 0.6.0 handoff

- Status: in_progress
- Scope: repo
- Created: 2026-11-28
- Updated: 2026-11-28
- Commit: uncommitted

State as of 2026-11-28.

Source of truth for scope and order: [release-0.6.0.md](release-0.6.0.md) and
the GitHub milestone 0.6.0. This file records where the work stands and how to
pick it up.

## Release state

- 0.5.3 is on npm.
- 0.5.4 (security and trust fixes only) is fully merged on main. Version PR #158 is ready.
- 0.5.4 needs one owner step:

  ```sh
  git switch main && git pull && bun run bootstrap:npm-trust -- --publish --trust
  ```

  It prompts for npm 2FA. It publishes the placeholder packages
  `@kitsunekode/sweep-engine-linux-64-musl` and
  `@kitsunekode/sweep-engine-linux-arm64-musl`, then configures trusted
  publishing. After that, merge #158 and the release workflow publishes.

- `TAP_GITHUB_TOKEN` and `SCOOP_BUCKET_TOKEN` (release-downstream environment)
  are optional. Without them, `release-downstream.yml` skips the Homebrew
  formula and Scoop bucket updates with a notice. Add them later and re-run the
  downstream workflow to update Homebrew and Scoop.
- After 0.5.4 publishes, publish these advisories:
  - GHSA-36f7-r6hx-j2hj (patched in 0.5.3)
  - GHSA-j27q-8mpf-vj8g (patched in 0.5.3)
  - GHSA-vxcj-x88p-r2xr (affected <=0.5.3, patched in 0.5.4)
- Hold every PR with a minor changeset until 0.5.4 is out, so it does not fold into the patch.

## Open PRs and merge order (after 0.5.4)

| PR                           | What                                                                        | State                                                                                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #158                         | version packages 0.5.4                                                      | Ready. Merge first.                                                                                                                                                     |
| #163 -> #167 -> #178         | TUI C+ tokens, projects view, modal shell                                   | Green. Merge in order.                                                                                                                                                  |
| #184 -> #198 -> #200 -> #206 | TUI C+ batches 2-5 (confirm/apply, full view, palette/inspect/help, polish) | Rebase onto main after #178. The only failing test (uniqueBytesPartial hardlink cap, 800 vs 500) comes from the stack base predating #181. It should pass after rebase. |
| #166                         | `sweep widget --json`                                                       | Final CodeRabbit round done (5eb7380). Cross-process cache race deferred to #203.                                                                                       |
| #179                         | clearer doctor/status/scan output                                           | Green.                                                                                                                                                                  |
| #182                         | README and user guides                                                      | Windows failure was the #204 flake. Re-run.                                                                                                                             |
| #199                         | 0.6.0 toolchain (Bun, Rust/Zig, Changesets 3, TS7, #114 thin entrypoint)    | Final fix round done (fab4b2a). Draft until CI is green.                                                                                                                |
| #201                         | apply lifecycle: host-bound fail-stop (#185)                                | Grok security review approved with follow-ups. Final fix round in progress (CodeRabbit and Grok items).                                                                 |
| #202                         | website C+ tokens and chrome                                                | In progress.                                                                                                                                                            |
| #85                          | AUR package                                                                 | Conflicting. Rebuild needed. Waits on AUR account.                                                                                                                      |

## Review rules

- At most 2 review rounds per PR. After the final round, only regressions block. Older problems become follow-up issues.
- Use an external reviewer only for risky PRs: security, deletion, release tooling, large changes. Small fixes are verified by tests and CI.
- Check every TUI AFTER screenshot by eye before merging a TUI PR.
- The confirm dialog keeps the per-category rebuild text and always shows the size-ceiling note. Safety lines wrap, never truncate.

## Remaining 0.6.0 work not started

- **Safety:** #187, #188, #186 (queued in the same Devin session as #201).
- **OpenTUI 0.9:** renderer-only PR, after the TUI stack merges.
- **`sweep space`:** read-only, no new deletion authority.
- **Kuwai thin panel:** uses `sweep widget --json`. Kuwai never launches deletion. Kuwai design PR kuwai#18 waits on owner answers for fonts, clock and icons.
- **AUR and winget:** AUR (#85 rebuild) and winget wait on owner accounts and identifiers.
- **Follow-ups:**
  - #203: widget cache cross-process race
  - #204: Windows git-backed test flakes
  - #208: importing `dist/sweep.js` boots the CLI
  - the rest of milestone 0.6.0
- **Release candidates:** `0.6.0-rc.N` on npm `next` and GitHub prereleases. Homebrew, Scoop, AUR and winget get stable only.
- **Final review:** UI, README and docs reviewed by Antigravity-2 before stable.

## Owner decisions still open

- AUR and winget accounts and identifiers.
- Test hardware per platform: Linux x64 and ARM64, macOS ARM64 and Intel, Windows x64.
- mise/aqua listing (recommended: yes).
- Kuwai fonts, clock and icons.

## Isolation rules for agents

- Run everything with `TMPDIR`, `SWEEP_CONFIG_DIR`, `SWEEP_CACHE_DIR`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` and `HOME` under `/var/tmp`.
- Never touch the live Kuwai shell (`qs -p ~/.local/share/kuwai/shell`), `~/.config/kuwai`, `~/Projects/rice` or `kuwai-shell.service`. Never run `kuwai restart`.

## Known noise

- Vercel fails on every PR because of the free-plan build rate limit. It is not a required check.
- CodeRabbit is at its free review limit and skips PRs whose base is not main.
- Windows git-backed tests flake on 5 s timeouts and EBUSY (#204).
