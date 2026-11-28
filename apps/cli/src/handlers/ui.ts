import type { SweepUiOutcome, UiApplyFn } from "@kitsunekode/sweep-ui/outcome";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

import { fileURLToPath } from "node:url";
import type { CliOptions } from "@kitsunekode/sweep-protocol";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import { CATALOG_PATTERNS, DEFAULT_PATTERN_SET } from "@kitsunekode/sweep-core/catalog";
import { isColdRequested, tryDropPageCache } from "@kitsunekode/sweep-core/cold";
import {
  GuardrailError,
  assertSafeReadOnlyRoot,
  assertSizeLimit,
  assertTargetDirectory,
} from "@kitsunekode/sweep-core/guardrails";
import { getSelectedBytes } from "@kitsunekode/sweep-core/plan";
import { lookupExecutable } from "@kitsunekode/sweep-core/rust-engine";
import {
  printAborted,
  printCleanResult,
  printDryRunNotice,
  printInterrupted,
} from "@kitsunekode/sweep-display";
import { EXIT, exitWith, handleFatalError } from "../errors.js";
import {
  applyNoColor,
  assertOpenTuiAvailable,
  drainStdout,
  executePlanDeletion,
  resolveEngineBackend,
  resolveScanConfig,
  resolveSelectionPolicy,
  resolveScanTarget,
  resolveTargetPath,
  warnIgnoredOptions,
} from "./shared.js";

function isModuleNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: string }).code;
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true;
  return (error as { name?: string }).name === "ResolveMessage";
}

function isBunRuntime(): boolean {
  return typeof process.versions.bun === "string";
}

export function resolveBunExecutable(): string | undefined {
  const bunBinary = lookupExecutable("bun").resolvedPath;
  if (!bunBinary) return undefined;
  const probe = spawnSync(bunBinary, ["--version"], { stdio: "ignore" });
  return !probe.error && probe.status === 0 ? bunBinary : undefined;
}

/**
 * The interactive UI depends on OpenTUI's native FFI, which needs the Bun
 * runtime. When `sweep ui` is launched under Node, transparently re-exec the
 * same command under Bun if it is installed; otherwise fail with clear guidance.
 * Returns true when the caller should continue (already on Bun).
 */
function ensureBunRuntimeForUi(): boolean {
  if (isBunRuntime()) return true;

  const bunBinary = resolveBunExecutable();
  if (!bunBinary) {
    throw new GuardrailError(
      "The interactive UI (`sweep ui`) needs the Bun runtime.\n" +
        "  • Install Bun: https://bun.sh\n" +
        "  • Or use `sweep` / `sweep clean` / `sweep scan` instead (these run on Node).",
    );
  }

  const script = process.argv[1] ?? fileURLToPath(import.meta.url);
  const result = spawnSync(bunBinary, [script, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.exit(result.status ?? 1);
}

/**
 * Runtime contract for the OpenTUI app. Declared locally so the Node CLI does
 * only imports a type-only outcome module; React/JSX is loaded dynamically.
 */
interface UiInit {
  catalogPatterns?: string[];
  disabledPatterns?: string[];
  extraPatterns?: string[];
}

export interface SweepUiModule {
  runSweepUiStreaming: (options: {
    targetDir: string;
    config: import("@kitsunekode/sweep-protocol").SweepConfig;
    selectionPolicy: import("@kitsunekode/sweep-protocol").SelectionPolicy;
    engine: "js" | "rust";
    forceLarge?: boolean;
    resourceProfile?: import("@kitsunekode/sweep-protocol").ResourceProfile | undefined;
    dryRun?: boolean;
    trash?: boolean;
    /**
     * In-session apply channel for queued and single-row deletes (x). Runs the full
     * engine apply pipeline quietly - the TUI owns the screen, so progress
     * lines must not print. History is appended inside the channel.
     */
    apply?: UiApplyFn;
    init?: UiInit;
    initialView?: "projects" | "folders";
    theme?: "auto" | "dark" | "light";
    switchTarget?: (path: string) => {
      targetDir: string;
      config: import("@kitsunekode/sweep-protocol").SweepConfig;
      init?: UiInit;
      warnings?: string[];
    };
  }) => Promise<SweepUiOutcome>;
  runSweepSpaceUi: (options: {
    targetDir: string;
    unsupportedMessage?: string | undefined;
    metric?: "allocated" | "apparent" | undefined;
    resourceProfile?: import("@kitsunekode/sweep-protocol").ResourceProfile | undefined;
    theme?: "auto" | "dark" | "light" | undefined;
  }) => Promise<SweepUiOutcome>;
}

const SPACE_UNSUPPORTED_MESSAGE =
  "sweep space is currently available only on Linux; other platforms need a qualified native space engine";

function explicitViewWasPassed(): boolean {
  return process.argv.slice(2).some((arg) => arg === "--view" || arg.startsWith("--view="));
}

function canonicalExistingDirectory(path: string): string {
  assertTargetDirectory(path);
  const canonical = realpathSync(path);
  assertTargetDirectory(canonical);
  return canonical;
}

function resolveSpaceUiTarget(pathArg: string): string {
  const resolved = resolveTargetPath(pathArg);
  if (process.platform === "linux") assertSafeReadOnlyRoot(resolved);
  return canonicalExistingDirectory(resolved);
}

function isHomeTarget(pathArg: string): boolean {
  try {
    const target = canonicalExistingDirectory(resolveTargetPath(pathArg));
    const home = canonicalExistingDirectory(homedir());
    return process.platform === "win32" || process.platform === "darwin"
      ? target.toLowerCase() === home.toLowerCase()
      : target === home;
  } catch {
    return false;
  }
}

function assertReadOnlySpaceInvocation(opts: CliOptions): void {
  const destructive: string[] = [];
  if (opts.yes) destructive.push("--yes");
  if (opts.dryRun) destructive.push("--dry-run");
  if (opts.trash) destructive.push("--trash");
  if (opts.forceLarge) destructive.push("--force-large");
  if (opts.allowDangerous) destructive.push("--allow-dangerous");
  if (opts.includeDangerous) destructive.push("--include-dangerous");
  if (destructive.length > 0) {
    throw new GuardrailError(
      `SpaceView is read-only and accepts no deletion or selection authority flags: ${destructive.join(", ")}`,
    );
  }
  if (opts.engine === "rust") {
    throw new GuardrailError(
      "The Rust space engine is not available yet. Use --engine js (or auto) for the fail-closed Linux implementation.",
    );
  }
}

/**
 * Load the OpenTUI app. In a published build, `sweep-ui.js` is emitted next to
 * the bundled `sweep.js`; running from source falls back to the workspace
 * package so `sweep ui` works in development too.
 *
 * Standalone compiled binaries register the UI module statically at startup
 * (see bin-standalone.ts) so Bun embeds the UI code and OpenTUI native assets;
 * that registration short-circuits the dynamic resolution below.
 */
export function registerUiModule(mod: SweepUiModule): void {
  registeredUiModule = mod;
}

export function hasRegisteredUiModule(): boolean {
  return registeredUiModule !== null;
}

let registeredUiModule: SweepUiModule | null = null;

async function loadSweepUi(): Promise<SweepUiModule> {
  if (registeredUiModule) return registeredUiModule;
  const sibling = new URL("./sweep-ui.js", import.meta.url).href;
  const workspacePackage = "@kitsunekode/sweep-ui";
  try {
    return (await import(sibling)) as SweepUiModule;
  } catch (error) {
    if (!isModuleNotFound(error)) throw error;
    try {
      return (await import(workspacePackage)) as SweepUiModule;
    } catch {
      throw error;
    }
  }
}

export async function handleUi(pathArg: string, opts: CliOptions): Promise<void> {
  applyNoColor(opts.color);
  // The TUI is interactive: JSON/quiet/verbose have no meaning inside it.
  // yes/force-large gate --force-large; trash/dry-run reach the UI directly.
  warnIgnoredOptions(opts, "ui", {
    scans: true,
    except: ["--yes", "--force-large", "--trash", "--dry-run", "--max-size-gb"],
  });

  try {
    const routeToSpace =
      opts.view === "space" || (!explicitViewWasPassed() && isHomeTarget(pathArg));
    const targetDir = routeToSpace ? resolveSpaceUiTarget(pathArg) : resolveScanTarget(pathArg);

    // Both ends must be a TTY: stdout paints, stdin must be raw-mode capable
    // (piped stdin would leave the UI with no keyboard).
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new GuardrailError("sweep ui requires an interactive TTY (stdin and stdout).");
    }
    // TERM=dumb can't render the ANSI/mouse stream the UI emits - raw escape
    // bytes would paint garbage and "keypresses" arrive without sequences.
    if (process.env.TERM === "dumb") {
      throw new GuardrailError(
        "sweep ui can't run on a dumb terminal (TERM=dumb) - use `sweep scan`/`sweep plan` instead.",
      );
    }

    // Native FFI for the TUI requires Bun; re-exec under Bun when on Node.
    ensureBunRuntimeForUi();

    if (opts.forceLarge && !opts.yes && !opts.dryRun) {
      throw new GuardrailError(
        "--force-large requires --yes as explicit large-operation authorization. The TUI still confirms each apply.",
      );
    }

    const selectionPolicy = resolveSelectionPolicy(opts);
    const engine = resolveEngineBackend(opts);

    // Cold mode announces itself BEFORE the TUI takes the screen - the
    // drop attempt inside a scan is silent by design, so without this a
    // `sweep ui --cold` run gives no sign the mode is even armed. Rescans
    // (`r`) still drop silently per-scan.
    if (isColdRequested()) {
      const drop = tryDropPageCache();
      console.error(
        drop.dropped
          ? `cold: ${drop.detail}`
          : `note: cold run - ${drop.detail}; scans may still hit warm cache`,
      );
    }

    const scanConfig = resolveScanConfig(targetDir, opts);
    // ctrl-o can move the session; every folder it visits keeps its own
    // config, so each apply checks against the ceiling of the plan's folder.
    const configs = new Map([[targetDir, scanConfig]]);
    const configFor = (dir: string) => configs.get(dir) ?? resolveScanConfig(dir, opts);
    const uiInit = (config: typeof scanConfig): UiInit => ({
      // The pane lists the whole curated catalog; extraPatterns carries what
      // is enabled beyond defaults (opt-in catalog picks + customs alike).
      catalogPatterns: [...CATALOG_PATTERNS],
      disabledPatterns: config.disabledPatterns ?? [],
      extraPatterns: config.patterns.filter((pattern) => !DEFAULT_PATTERN_SET.has(pattern)),
    });

    // A standalone binary registers the UI it embedded; there is no
    // node_modules to resolve @opentui/core from, and none is needed.
    if (!registeredUiModule) await assertOpenTuiAvailable();

    const uiModule = await loadSweepUi();
    const { runSweepUiStreaming } = uiModule;

    if (routeToSpace) {
      assertReadOnlySpaceInvocation(opts);
      const outcome = await uiModule.runSweepSpaceUi({
        targetDir,
        ...(process.platform === "linux" ? {} : { unsupportedMessage: SPACE_UNSUPPORTED_MESSAGE }),
        resourceProfile: opts.resourceProfile,
        ...(opts.theme ? { theme: opts.theme } : {}),
      });
      if (outcome.type === "abort" || outcome.type === "rescan") {
        printAborted();
        exitWith(EXIT.ABORTED);
      }
      throw new GuardrailError(
        "read-only SpaceView ended with a cleanup outcome; refusing to continue",
      );
    }

    const outcome = await runSweepUiStreaming({
      resourceProfile: opts.resourceProfile,
      ...(opts.forceLarge ? { forceLarge: true } : {}),
      targetDir,
      config: scanConfig,
      selectionPolicy,
      engine,
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.trash ? { trash: true } : {}),
      // Queued and single-row deletes (x) run through the same apply pipeline as the
      // exit path - revalidation, containment, outcomes, history - just
      // quietly, because the TUI owns the screen. Trash on rust resolves to
      // the js engine here so the stderr warning never paints over it.
      apply: (request) =>
        executePlanDeletion(
          request.plan,
          request.trash && request.engine === "rust" ? "js" : request.engine,
          {
            quiet: true,
            trash: request.trash,
            maxSizeGB: configFor(request.plan.targetDir).maxSizeGB,
            forceLarge: opts.forceLarge || request.overrideSizeLimit === true,
            ...(request.explicitSingleSelection ? { explicitSingleSelection: true } : {}),
            signal: request.signal,
            ...(request.onProgress ? { onProgress: request.onProgress } : {}),
          },
        ),
      init: uiInit(scanConfig),
      initialView: opts.view === "full" ? "folders" : "projects",
      ...(opts.theme ? { theme: opts.theme } : {}),
      // The same resolution `sweep ui <path>` runs: protected roots and
      // unreadable folders refuse here, and the refusal is shown in the UI.
      switchTarget: (path) => {
        const next = resolveScanTarget(path);
        const warnings: string[] = [];
        const config = resolveScanConfig(next, opts, (message) => warnings.push(message));
        configs.set(next, config);
        return { targetDir: next, config, init: uiInit(config), warnings };
      },
    });

    if (outcome.type === "done") {
      console.log(
        `${outcome.deletedCount} deleted · ${outcome.movedCount} moved to trash · ${outcome.failedCount} failed · ${outcome.unattemptedCount} unattempted`,
      );
      if (outcome.viewError)
        console.error(`Interactive view failed: ${sanitizeTerminalText(outcome.viewError)}`);
      if (outcome.unknownOutcome)
        console.error(
          "An apply outcome is unknown. Inspect disk and the recovery journal before retrying.",
        );
      await drainStdout();
      exitWith(
        outcome.viewError || outcome.unknownOutcome || outcome.failedCount > 0
          ? EXIT.FAILURE
          : outcome.interrupted
            ? EXIT.ABORTED
            : EXIT.OK,
      );
    }

    if (outcome.type === "abort") {
      printAborted();
      exitWith(EXIT.ABORTED);
    }

    if (outcome.type === "rescan") {
      // Streaming mode rescans internally; this outcome is legacy.
      printAborted();
      exitWith(EXIT.ABORTED);
    }

    const selectedPlan = outcome.plan;
    // The reviewed dialog choice wins, including an explicit flip off.
    const useTrash = outcome.trash ?? Boolean(opts.trash);

    if (selectedPlan.selectedCandidateIds.length === 0) {
      console.log("Nothing selected.");
      await drainStdout();
      exitWith(EXIT.OK);
    }

    if (opts.dryRun) {
      printDryRunNotice();
      await drainStdout();
      exitWith(EXIT.OK);
    }

    const forceLarge = Boolean(opts.forceLarge) || outcome.overrideSizeLimit === true;
    const planConfig = configFor(selectedPlan.targetDir);
    assertSizeLimit(getSelectedBytes(selectedPlan), planConfig.maxSizeGB, forceLarge);

    const { report, cleanResult, interrupted, trashDir } = await executePlanDeletion(
      selectedPlan,
      engine,
      {
        maxSizeGB: planConfig.maxSizeGB,
        forceLarge,
        ...(outcome.explicitSingleSelection ? { explicitSingleSelection: true } : {}),
        ...(useTrash ? { trash: true } : {}),
      },
    );

    printCleanResult(
      {
        ...cleanResult,
        failedPaths: report.failedPaths,
      },
      {
        ...(report.outcomes ? { outcomes: report.outcomes } : {}),
        ...(trashDir ? { trashDir } : {}),
      },
    );
    if (interrupted) {
      printInterrupted(report.deletedCount, selectedPlan.selectedCandidateIds.length, {
        verb: trashDir ? "moved" : "deleted",
      });
    }

    await drainStdout();
    exitWith(interrupted ? EXIT.ABORTED : report.failedCount > 0 ? EXIT.FAILURE : EXIT.OK);
  } catch (err) {
    handleFatalError(err);
  }
}
