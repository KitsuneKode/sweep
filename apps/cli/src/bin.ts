import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeProgram } from "./cli.js";
import { installGlobalErrorHandlers } from "./global-errors.js";

function isDirectInvocation(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    // npm bin links and Windows .cmd shims do not always hand the runtime the
    // same spelling or link target as import.meta.url; compare canonical files.
    const invoked = pathToFileURL(realpathSync(argv1)).href;
    const current = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
    return invoked === current;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  installGlobalErrorHandlers();
  makeProgram().parse();
}
