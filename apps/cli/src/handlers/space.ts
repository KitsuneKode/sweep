import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type {
  CliOptions,
  SpaceEvent,
  SpaceMetric,
  SpaceReport,
  SpaceScope,
} from "@kitsunekode/sweep-protocol";
import { assertSafeReadOnlyRoot, GuardrailError } from "@kitsunekode/sweep-core/guardrails";
import {
  inferSpaceScope,
  readSpaceCacheSnapshot,
  redactSpaceReport,
  scanSpace,
  writeSpaceCacheSnapshot,
} from "@kitsunekode/sweep-core/space";
import { createSpinner, printSpaceReport } from "@kitsunekode/sweep-display";
import { EXIT, exitWith, handleFatalError } from "../errors.js";
import { JsonOutput } from "../json-output.js";

export interface SpaceCommandOptions extends CliOptions {
  scope?: SpaceScope;
  metric?: SpaceMetric;
  cache?: boolean;
  redact?: boolean;
  jsonStream?: boolean;
}

function resolveSpaceTarget(pathArg: string): string {
  const expanded =
    pathArg === "~"
      ? homedir()
      : pathArg.startsWith("~/") || pathArg.startsWith(`~${sep}`)
        ? resolve(homedir(), pathArg.slice(2))
        : pathArg;
  const resolved = resolve(expanded);
  assertSafeReadOnlyRoot(resolved);
  return realpathSync(resolved);
}

function assertReadOnlyInvocation(opts: SpaceCommandOptions): void {
  const destructive: string[] = [];
  if (opts.yes) destructive.push("--yes");
  if (opts.dryRun) destructive.push("--dry-run");
  if (opts.trash) destructive.push("--trash");
  if (opts.forceLarge) destructive.push("--force-large");
  if (opts.allowDangerous) destructive.push("--allow-dangerous");
  if (opts.includeDangerous) destructive.push("--include-dangerous");
  if (destructive.length > 0) {
    throw new GuardrailError(
      `sweep space is read-only and accepts no deletion or selection authority flags: ${destructive.join(", ")}`,
    );
  }

  const inapplicable: string[] = [];
  if ((opts.pattern ?? []).length > 0) inapplicable.push("--pattern");
  if ((opts.disabledPattern ?? []).length > 0) inapplicable.push("--disabled-pattern");
  if ((opts.ignore ?? []).length > 0) inapplicable.push("--ignore");
  if (opts.depth !== undefined) inapplicable.push("--depth");
  if (opts.maxSizeGb !== undefined) inapplicable.push("--max-size-gb");
  if (opts.idle !== undefined) inapplicable.push("--idle");
  if (opts.select !== undefined && opts.select !== "default") inapplicable.push("--select");
  if (inapplicable.length > 0) {
    throw new GuardrailError(
      `sweep space reports the whole tree and does not accept cleanup scan filters: ${inapplicable.join(", ")}`,
    );
  }

  if (opts.engine === "rust") {
    throw new GuardrailError(
      "The Rust space engine is not available yet. Use --engine js (or auto) for the fail-closed Linux implementation.",
    );
  }
}

function redactSpaceEvent(event: SpaceEvent): SpaceEvent {
  if (event.type === "space_started") {
    return {
      ...event,
      targetDir:
        event.scope === "home" ? "<home>" : event.scope === "volume" ? "<volume>" : "<target>",
      redacted: true,
      ...(event.volume
        ? {
            volume: {
              ...event.volume,
              mountPoint: "<volume-1>",
              ...(event.volume.fsType !== undefined ? { fsType: "<unknown>" } : {}),
            },
          }
        : {}),
    };
  }
  if (event.type === "space_progress") {
    const { currentDir: _omitted, ...rest } = event;
    return rest;
  }
  if (event.type === "space_completed") {
    return { type: "space_completed", report: redactSpaceReport(event.report) };
  }
  return { type: event.type, code: event.code };
}

function visibleReport(report: SpaceReport, redact: boolean | undefined): SpaceReport {
  return redact ? redactSpaceReport(report) : report;
}

export async function handleSpace(pathArg: string, opts: SpaceCommandOptions): Promise<void> {
  try {
    if (!opts.color) process.env.NO_COLOR = "1";
    assertReadOnlyInvocation(opts);
    if (opts.json && opts.jsonStream) {
      throw new GuardrailError(
        "Choose one: --json emits a final report; --json-stream emits NDJSON space events.",
      );
    }
    const targetDir = resolveSpaceTarget(pathArg);
    const scope = inferSpaceScope(targetDir, opts.scope);
    const metric = opts.metric ?? "allocated";
    const cachedSnapshot =
      opts.cache !== false ? readSpaceCacheSnapshot(targetDir, { scope, metric }) : undefined;
    const cachedAgeMs = cachedSnapshot
      ? Math.max(0, Date.now() - Date.parse(cachedSnapshot.createdAt))
      : undefined;
    const spinner =
      !opts.json && !opts.jsonStream && !opts.quiet && process.stdout.isTTY
        ? createSpinner(
            cachedSnapshot
              ? `cached ${Math.floor((cachedAgeMs ?? 0) / 1000)}s ago, scanning fresh...`
              : `scanning ${targetDir}`,
          )
        : undefined;
    try {
      const streamOutput = opts.jsonStream ? new JsonOutput(process.stdout) : undefined;
      let lastProgressEmit = 0;
      const emitEvent = (event: SpaceEvent) => {
        streamOutput?.write(`${JSON.stringify(opts.redact ? redactSpaceEvent(event) : event)}\n`);
      };
      emitEvent({
        type: "space_started",
        targetDir,
        scope,
        redacted: opts.redact === true,
      });
      const report = await scanSpace(targetDir, {
        ...(opts.scope ? { scope: opts.scope } : {}),
        ...(opts.metric ? { metric: opts.metric } : {}),
        ...(opts.resourceProfile ? { resourceProfile: opts.resourceProfile } : {}),
        onProgress: (progress) => {
          spinner?.update(
            `scanning ${progress.currentDir ?? targetDir} · ${progress.scannedFiles.toLocaleString()} files`,
          );
          const now = performance.now();
          if (streamOutput && now - lastProgressEmit >= 100) {
            lastProgressEmit = now;
            emitEvent({ type: "space_progress", ...progress });
          }
        },
      });
      spinner?.stop();
      if (opts.cache !== false) writeSpaceCacheSnapshot(targetDir, report);
      const outputReport = visibleReport(report, opts.redact);
      if (opts.jsonStream) {
        emitEvent({ type: "space_completed", report });
        await streamOutput!.flush();
      } else if (opts.json) {
        const output = new JsonOutput(process.stdout);
        output.write(`${JSON.stringify(outputReport, null, 2)}\n`);
        await output.flush();
      } else {
        printSpaceReport(outputReport, {
          ...(opts.quiet ? { quiet: true } : {}),
          ...(opts.verbose ? { verbose: true } : {}),
        });
      }
      exitWith(EXIT.OK);
    } catch (error) {
      spinner?.stop();
      throw error;
    }
  } catch (error) {
    if (opts.redact) {
      const redacted = new GuardrailError(
        "sweep space failed; diagnostic details are redacted",
        error instanceof GuardrailError ? error.code : EXIT.FAILURE,
      );
      handleFatalError(redacted, { json: opts.json || opts.jsonStream });
    }
    handleFatalError(error, { json: opts.json || opts.jsonStream });
  }
}
