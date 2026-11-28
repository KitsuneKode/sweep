import { installGlobalErrorHandlers, makeProgram } from "./index.js";

if (import.meta.main) {
  installGlobalErrorHandlers();
  makeProgram().parse();
}
