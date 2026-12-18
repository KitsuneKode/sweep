/**
 * Regenerate `schemas/config.schema.json` from `CONFIG_FIELDS`.
 *
 *   bun run --cwd packages/protocol schema:config
 *
 * The output goes through oxfmt so the committed file matches what the
 * formatter and lint-staged would leave behind. `config-schema.test.ts`
 * fails when the committed file and the generator disagree.
 */

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderConfigSchema } from "../src/config-schema.js";

const PROTOCOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(PROTOCOL_ROOT, "schemas", "config.schema.json");

writeFileSync(OUT, renderConfigSchema());
const fmt = spawnSync("oxfmt", [OUT], { cwd: PROTOCOL_ROOT, stdio: "inherit", shell: false });
if (fmt.status !== 0) {
  console.error(`oxfmt exited ${fmt.status ?? fmt.signal}; ${OUT} is written but unformatted`);
  process.exit(1);
}
console.log(`wrote ${OUT}`);
