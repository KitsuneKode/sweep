---
"@kitsunekode/sweep": minor
---

`.sweeprc` and the global `config.json` accept a `$schema` key, so editors can validate and complete config files. The package now ships the generated schema at `dist/config.schema.json` (`https://unpkg.com/@kitsunekode/sweep/dist/config.schema.json`), and `sweep schema` includes it as `schemas.config`. `$schema` must be a string; every other unknown key is still rejected. Pattern saves from the terminal UI keep an existing `$schema`, and a new nested `.sweeprc` does not copy its parent's.
