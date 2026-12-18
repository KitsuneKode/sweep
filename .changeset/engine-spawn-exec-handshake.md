---
"@kitsunekode/sweep": patch
---

Make spawned native-engine verification race-free. Controlled apply engines now emit a post-exec handshake before reading the plan; the host verifies the spawned process image only after that synchronization point and does not write protected apply input beforehand. Engines without the handshake capability are refused before deletion with instructions to update the native package.
