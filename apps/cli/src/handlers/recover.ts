import { resolve } from "node:path";
import { recoverApplyJournal } from "@kitsunekode/sweep-core/apply-session";
import { sanitizeTerminalText, type CliOptions } from "@kitsunekode/sweep-protocol";
import { EXIT, exitWith, handleFatalError } from "../errors.js";
import { drainStdout, writeJson, warnIgnoredOptions } from "./shared.js";

/** Recovery only reports observations; it cannot restore or delete data. */
export async function handleRecover(
  options: CliOptions & { journal: string; json?: boolean },
): Promise<void> {
  warnIgnoredOptions(options, "recover", { except: ["--json"] });
  try {
    const report = recoverApplyJournal(resolve(options.journal));
    if (options.json) writeJson(report);
    else {
      const label = report.complete
        ? "Completed"
        : `${report.health[0]!.toUpperCase()}${report.health.slice(1)}`;
      console.log(`${label} apply journal: ${sanitizeTerminalText(report.journalPath)}`);
      console.log(`Target: ${sanitizeTerminalText(report.targetDir || "unavailable")}`);
      console.log(`Schema: ${report.schemaVersion ?? "unavailable"}`);
      if (report.stopped !== undefined)
        console.log(`Stopped early: ${report.stopped ? "yes" : "no"}`);
      if (report.parseError)
        console.log(`Journal health problem: ${sanitizeTerminalText(report.parseError)}`);
      if (report.activeSession)
        console.log(
          `Apply lock held: host PID ${report.activeSession.pid} (${report.activeSession.processStatus}). This is an observation, not proof a crashed session is safe to unlock.`,
        );
      const counts = new Map<string, number>();
      for (const candidate of report.candidates)
        counts.set(candidate.status, (counts.get(candidate.status) ?? 0) + 1);
      for (const [status, count] of counts) console.log(`${status}: ${count}`);
      const recorded = report.candidates.filter(
        (candidate) => candidate.recordedStatus !== undefined,
      );
      if (recorded.length || report.recordedTrashMoves?.length)
        console.log(
          `Uncommitted evidence: ${recorded.length} outcome records · ${report.recordedTrashMoves?.length ?? 0} trash moves. These records do not establish the final disk state.`,
        );
      if (!report.complete)
        console.log(
          "Unknown means deletion may have been partial. Inspect the filesystem and rescan; this command never retries operations or releases an apply lock.",
        );
    }
    await drainStdout();
    exitWith(report.complete ? EXIT.OK : EXIT.WARN);
  } catch (error) {
    handleFatalError(error, { json: options.json });
  }
}
