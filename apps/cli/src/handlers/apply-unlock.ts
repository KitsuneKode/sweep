import { removeProvenStaleApplyLocks } from "@kitsunekode/sweep-core/apply-authority";
import { sanitizeTerminalText, type CliOptions } from "@kitsunekode/sweep-protocol";
import { EXIT, exitWith, handleFatalError } from "../errors.js";
import { drainStdout, writeJson, warnIgnoredOptions } from "./shared.js";

/** Explicit guided stale-lock takeover. The core removes only owners proven
 * dead on this host/boot; uncertain, cross-host, reused-pid, and malformed
 * locks are kept and reported. */
export async function handleApplyUnlock(options: CliOptions & { json?: boolean }): Promise<void> {
  warnIgnoredOptions(options, "apply-unlock", { except: ["--json"] });
  try {
    const result = removeProvenStaleApplyLocks();
    if (options.json) writeJson({ type: "apply_unlock", ...result });
    else {
      if (result.removed.length === 0) console.log("No apply locks were proven stale.");
      for (const path of result.removed)
        console.log(`Removed proven-stale apply lock: ${sanitizeTerminalText(path)}`);
      for (const lock of result.kept)
        console.log(`Kept apply lock: ${sanitizeTerminalText(lock.path)} (${lock.reason})`);
      if (result.kept.length > 0)
        console.log(
          "Kept locks were not proven safe to remove. Inspect their journals and owners; sweep never deletes uncertain lock state.",
        );
    }
    await drainStdout();
    exitWith(result.kept.length > 0 ? EXIT.WARN : EXIT.OK);
  } catch (error) {
    handleFatalError(error, { json: options.json });
  }
}
