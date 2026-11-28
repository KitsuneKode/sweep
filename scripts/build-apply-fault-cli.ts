/** Build a CLI bundle with the compile-time apply fault hook enabled.
 * This artifact is qualification-only; the normal build defines the hook false.
 */
import { resolve } from "node:path";
import { buildCliBundle } from "./bundle.js";

const outdir = process.argv[2];
if (!outdir) throw new Error("usage: bun scripts/build-apply-fault-cli.ts <outdir>");
await buildCliBundle({ outdir: resolve(outdir), applyFaultInjection: true });
