---
"@kitsunekode/sweep": patch
---

Prevent the executable bundle from starting the CLI when `dist/sweep.js` is imported as a module; the bin now boots only for a direct canonical invocation.
