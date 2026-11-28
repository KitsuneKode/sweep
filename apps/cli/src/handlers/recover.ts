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
    if (options.json) writeJson({ ...report, schemaVersion: safeSchema(report.schemaVersion) });
    else {
      const label = report.complete
        ? "Completed"
        : `${report.health[0]!.toUpperCase()}${report.health.slice(1)}`;
      console.log(`${label} apply journal: ${sanitizeTerminalText(report.journalPath)}`);
      console.log(`Target: ${sanitizeTerminalText(report.targetDir || "unavailable")}`);
      // The parser admits only a safe integer here; format it as one anyway so a
      // journal can never place raw text on the terminal through this line.
      console.log(`Schema: ${formatSchema(report.schemaVersion)}`);
      console.log(
        `Receipt: ${
          report.receipt === "committed"
            ? "committed"
            : report.receipt === "provisional"
              ? "provisional (written, but its commit record never followed a successful sync)"
              : "none"
        }`,
      );
      if (report.trustIssue)
        console.log(
          `Untrusted journal: ${report.trustIssue.replace(/_/g, " ")}. Its records are not evidence; it is never pruned automatically.`,
        );
      for (const move of report.trashMoves.filter((entry) => entry.durable === false))
        console.log(
          `Moved, durability unknown: ${sanitizeTerminalText(move.path)} -> ${sanitizeTerminalText(move.destination)}. The payload was at the destination, but its directories could not be synced.`,
        );
      if (report.lockOwnerUnknown)
        console.log(
          "Apply lock held with an unreadable owner record: it may reference this journal.",
        );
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
    exitWith(report.complete && report.uncertain === 0 ? EXIT.OK : EXIT.WARN);
  } catch (error) {
    handleFatalError(error, { json: options.json });
  }
}

function safeSchema(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function formatSchema(value: unknown): string {
  const schema = safeSchema(value);
  return schema === undefined ? "unavailable" : String(schema);
}
