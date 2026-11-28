---
"@kitsunekode/sweep": patch
---

Write schema-versioned durable apply journals with exact per-candidate outcomes, a single fsynced terminal receipt sealed by a commit record, bounded conservative retention serialized under the apply lock, and read-only recovery/doctor health reporting. A journal that cannot be committed now fails the apply with an unknown outcome. A selection nested inside a failed recursive removal now reports `failed` (with `coveredBy`) instead of `unattempted`, and both engines sync a removed entry's parent directory before reporting it.
