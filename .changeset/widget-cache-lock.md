---
"@kitsunekode/sweep": patch
---

Concurrent `sweep widget` refreshes no longer lose each other's cache entries. Cache updates now take a short lock (`widget-v1.json.lock`) and re-read and merge the cache under it. The wait is bounded and never runs past `--timeout`; if the lock can't be taken, the cache write is skipped and reported like any other cache write failure. For the same root, a newer cached snapshot is kept over an older one.
