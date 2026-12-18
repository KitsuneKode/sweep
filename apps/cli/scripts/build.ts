import {
  buildCliBundle,
  buildLibBundle,
  buildUiBundle,
  copyConfigSchema,
} from "../../../scripts/bundle.ts";

await buildUiBundle();
await buildCliBundle();
await buildLibBundle();
copyConfigSchema();
