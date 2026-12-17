---
"@kitsunekode/sweep": patch
---

Speed up git-tracked checks on multi-repository scan roots by reusing nested `.git` observations from directory sizing, running JS git queries with bounded concurrency, and running Rust scan tracked checks in-process. Default `core.ignorecase` handling to case-insensitive on macOS and Windows when the key is absent from repository config.

One-shot native scans now check project activity in parallel while Git tracking runs. Worktree checks also overlap independent read-only queries. Projects with incomplete activity evidence stay out of idle cleanup. Older engines and streaming scans keep the JavaScript activity check.

The JavaScript fallback now verifies the repository before streaming its tracked paths. It refuses cleanup when the repository marker changes or the listing is incomplete. Sweep checks for newly created files and a changed default branch before reporting a worktree as merged.
