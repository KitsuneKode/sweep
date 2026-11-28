---
"@kitsunekode/sweep": patch
---

Speed up git-tracked checks on multi-repository scan roots by reusing nested `.git` observations from directory sizing, running JS git queries with bounded concurrency, and running Rust scan tracked checks in-process. Default `core.ignorecase` handling to case-insensitive on macOS and Windows when the key is absent from repository config.
