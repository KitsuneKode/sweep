---
"@kitsunekode/sweep": patch
---

Coordinate apply locks across configuration directories. Applies now register canonical target ancestry in a private per-user authority namespace, so exact and ancestor/descendant overlaps conflict even when runs use different `SWEEP_CONFIG_DIR` values while disjoint targets may proceed. Owner records carry host, boot, process, target, journal, and destructive-child evidence, and `sweep apply-unlock` provides explicit guided cleanup only for owners proven stale; uncertain cross-host, live, reused-pid, malformed, or native-child state remains locked and reported.
