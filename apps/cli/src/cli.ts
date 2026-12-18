import { Command, InvalidArgumentError, Option } from "commander";
import { parseIdleDuration } from "@kitsunekode/sweep-core/project-activity";
import { parseWidgetDuration } from "@kitsunekode/sweep-core/widget";
import {
  PROTOCOL_VERSION,
  SCAN_PLAN_SCHEMA,
  SCAN_EVENT_SCHEMA,
  APPLY_REPORT_SCHEMA,
  PROTOCOL_SHARED_SCHEMA,
  WIDGET_SNAPSHOT_SCHEMA,
  WIDGET_EVENT_SCHEMA,
  WIDGET_CACHE_SCHEMA,
  sanitizeTerminalText,
} from "@kitsunekode/sweep-protocol";
import { createPalette, formatError } from "@kitsunekode/sweep-display";
import { writeJson, drainStdout } from "./handlers/shared.js";
import { setFatalErrorJsonMode, EXIT, exitWith, handleFatalError } from "./errors.js";
import type { CliOptions } from "@kitsunekode/sweep-protocol";
import { handleApply } from "./handlers/apply.js";
import { handleClean } from "./handlers/clean.js";
import { handleCompletions } from "./handlers/completions.js";
import { handleDoctor } from "./handlers/doctor.js";
import { handleInit } from "./handlers/init.js";
import { handleInspect } from "./handlers/inspect.js";
import { handlePlan } from "./handlers/plan.js";
import { handleScan } from "./handlers/scan.js";
import { handleStatus } from "./handlers/status.js";
import { handleStats } from "./handlers/stats.js";
import { handleRecover } from "./handlers/recover.js";
import { handleUi } from "./handlers/ui.js";
import { handleWidget, type WidgetCliOptions } from "./handlers/widget.js";

// Injected at build time by apps/cli/scripts/build.ts via Bun.build define.
// Falls back to package.json version for `bun run dev`.
declare const __SWEEP_VERSION__: string | undefined;
export const VERSION = typeof __SWEEP_VERSION__ !== "undefined" ? __SWEEP_VERSION__ : "0.0.0-dev";

const HELP_EXAMPLE_ROWS: readonly (readonly [string, string])[] = [
  ["sweep", "Clean current directory (prompts before delete)"],
  ["sweep clean ~/projects/app", "Same as default, explicit clean command"],
  ["sweep --dry-run", "Preview deletions without changes"],
  ["sweep --trash", "Move candidates to .sweep-trash-<ts>/ (reversible)"],
  ["sweep init", "Scan, then write .sweeprc for this project"],
  ["sweep scan . --json", "Emit a machine-readable cleanup plan"],
  ["sweep ui .", "Interactive TUI for monorepo review"],
  ["sweep doctor --json", "Environment + config + dry-scan report"],
  ["sweep apply --plan plan.json --yes", "Apply a saved plan non-interactively"],
  ["sweep inspect --plan plan.json", "Inspect a saved plan without applying it"],
  ["sweep stats", "Show total reclaimed space"],
];

function formatHelpExamples(colorDisabled: boolean): string {
  const palette = createPalette(colorDisabled ? { depth: "none" } : {});
  const cmdWidth = Math.max(...HELP_EXAMPLE_ROWS.map(([cmd]) => cmd.length)) + 3;
  const rows = HELP_EXAMPLE_ROWS.map(
    ([cmd, desc]) =>
      `  ${palette.dim("$")} ${palette.accent(cmd.padEnd(cmdWidth))}${palette.dim(desc)}`,
  );
  return `\n${palette.bold("Examples:")}\n${rows.join("\n")}\n`;
}

function addOutputOptions<T extends Command>(command: T): T {
  return command
    .addOption(
      new Option("--json", "Emit structured JSON output")
        .default(false)
        .helpGroup("OUTPUT & DISPLAY:"),
    )
    .addOption(
      new Option("-q, --quiet", "Suppress non-essential output")
        .default(false)
        .helpGroup("OUTPUT & DISPLAY:"),
    )
    .addOption(
      new Option("--verbose", "Show per-candidate scan progress")
        .default(false)
        .helpGroup("OUTPUT & DISPLAY:"),
    );
}

function addScanOptions<T extends Command>(command: T): T {
  return (
    command
      .addOption(
        new Option("-p, --pattern <pattern>", "Add extra pattern, repeatable: -p .output -p .cache")
          .argParser((v: string, acc: string[]) => [...acc, v])
          .default([] as string[])
          .helpGroup("SELECTION & FILTERS:"),
      )
      .addOption(
        new Option("-i, --ignore <pattern>", "Add ignore pattern, repeatable")
          .argParser((v: string, acc: string[]) => [...acc, v])
          .default([] as string[])
          .helpGroup("SELECTION & FILTERS:"),
      )
      .addOption(
        new Option(
          "--disabled-pattern <pattern>",
          "Disable a default pattern for this run, repeatable",
        )
          .argParser((v: string, acc: string[]) => [...acc, v])
          .default([] as string[])
          .helpGroup("SELECTION & FILTERS:"),
      )
      .addOption(
        new Option("--depth <n>", "Max recursion depth (-1 = unlimited)")
          .argParser((v: string) => {
            // Strict digits only - parseInt("5x") -> 5 would silently mangle intent.
            if (!/^-?\d+$/.test(v)) {
              throw new InvalidArgumentError(`expected an integer, got "${v}"`);
            }
            return Number.parseInt(v, 10);
          })
          .helpGroup("SELECTION & FILTERS:"),
      )
      // .choices makes an unknown value a usage error - a typo like
      // `--select safe` mistyped must not silently select MORE (or less) than
      // asked.
      .addOption(
        new Option("--select <mode>", "Default selection policy")
          .choices(["default", "safe", "all", "none"])
          .default("default")
          .helpGroup("SELECTION & FILTERS:"),
      )
      .addOption(
        new Option("--include-dangerous", "Include dangerous candidates in selection")
          .default(false)
          .helpGroup("SELECTION & FILTERS:"),
      )
      .addOption(
        new Option(
          "--idle <age>",
          "Only select artifacts in projects untouched for at least <age> (e.g. 30d, 3m, 1y)",
        )
          .argParser((text: string) => {
            try {
              return parseIdleDuration(text);
            } catch (error) {
              throw new InvalidArgumentError((error as Error).message);
            }
          })
          .helpGroup("SELECTION & FILTERS:"),
      )
      .addOption(
        new Option("--config <path>", "Explicit config file path").helpGroup(
          "SELECTION & FILTERS:",
        ),
      )
      .addOption(
        new Option(
          "--max-size-gb <gib>",
          "Deletion byte ceiling in GiB (none disables a configured cap)",
        )
          .argParser((text: string) => {
            if (text === "none") return "none";
            const value = Number(text);
            if (
              !/^\d+(?:\.\d+)?$/.test(text) ||
              !Number.isFinite(value) ||
              value > Number.MAX_SAFE_INTEGER / 1024 ** 3
            ) {
              throw new InvalidArgumentError("expected a non-negative safe GiB value or none");
            }
            return value;
          })
          .helpGroup("SAFETY & MODE:"),
      )
      .addOption(
        new Option(
          "--engine <backend>",
          "Scan engine: auto (default - rust when its binary is available), rust, or js",
        )
          .choices(["auto", "rust", "js"])
          .default("auto")
          .helpGroup("OUTPUT & DISPLAY:"),
      )
      .addOption(
        new Option(
          "--resource-profile <profile>",
          "Scan resource allowance (logical memory, not RSS)",
        )
          .choices(["balanced", "low-memory"])
          .default("balanced")
          .helpGroup("OUTPUT & DISPLAY:"),
      )
      .addOption(
        new Option(
          "--cold",
          "Cold-start run: refresh the engine probe and drop OS page cache when permitted (dev)",
        )
          .default(false)
          .helpGroup("OUTPUT & DISPLAY:"),
      )
      .addOption(new Option("--no-color", "Disable color output").helpGroup("OUTPUT & DISPLAY:"))
  );
}

function addCleanAction(command: Command, groupOptions = false): Command {
  const withGroup = (opt: Option) => (groupOptions ? opt.helpGroup("SAFETY & MODE:") : opt);
  return command
    .argument("[path]", "Directory to sweep", ".")
    .addOption(
      withGroup(
        new Option("-n, --dry-run", "Preview deletions without making changes").default(false),
      ),
    )
    .addOption(
      withGroup(
        new Option("--trash", "Move candidates to .sweep-trash-<ts>/ instead of deleting").default(
          false,
        ),
      ),
    )
    .addOption(
      withGroup(
        new Option("--force-large", "Allow deletion exceeding maxSizeGB threshold").default(false),
      ),
    )
    .addOption(
      withGroup(
        new Option(
          "--allow-dangerous",
          "With --yes, allow dangerous items to be removed (each is listed first)",
        ).default(false),
      ),
    )
    .action(function (this: Command, pathArg: string) {
      void handleClean(pathArg, this.optsWithGlobals<CliOptions>());
    });
}

interface CliFactoryOverrides {
  handleWidget?: typeof handleWidget;
}

export function makeProgram(overrides: CliFactoryOverrides = {}): Command {
  const program = new Command();

  program
    .configureOutput({
      outputError: (message, write) => {
        const trimmed = message.replace(/\n$/, "");
        if (program.opts<{ json?: boolean }>().json) {
          const safeMessage = sanitizeTerminalText(trimmed);
          write(
            `${JSON.stringify({ type: "error", protocolVersion: PROTOCOL_VERSION, code: "invalid_arguments", exitCode: EXIT.GUARDRAIL, retryable: false, message: safeMessage })}\n`,
          );
          return;
        }
        const cleaned = trimmed.replace(/^error:\s*/i, "");
        write(formatError(cleaned, { stream: process.stderr }));
      },
    })
    .configureHelp({
      styleTitle: (str) =>
        createPalette(
          program.opts<{ color?: boolean }>().color === false ? { depth: "none" } : {},
        ).bold(str),
      styleCommandText: (str) => {
        const palette = createPalette(
          program.opts<{ color?: boolean }>().color === false ? { depth: "none" } : {},
        );
        return palette.bold(palette.accent(str));
      },
      styleOptionTerm: (str) =>
        createPalette(
          program.opts<{ color?: boolean }>().color === false ? { depth: "none" } : {},
        ).accent(str),
      styleSubcommandTerm: (str) =>
        createPalette(
          program.opts<{ color?: boolean }>().color === false ? { depth: "none" } : {},
        ).accent(str),
      styleArgumentTerm: (str) =>
        createPalette(
          program.opts<{ color?: boolean }>().color === false ? { depth: "none" } : {},
        ).dim(str),
    })
    .exitOverride((error) => exitWith(error.exitCode === 0 ? EXIT.OK : EXIT.GUARDRAIL))
    .name("sweep")
    .description("Safe, fast artifact cleanup for any project tree")
    .version(VERSION, "-V, --version")
    .addHelpText("after", () =>
      formatHelpExamples(program.opts<{ color?: boolean }>().color === false),
    );

  addScanOptions(program);
  addOutputOptions(program);
  program.addOption(
    new Option("-y, --yes", "Skip confirmation prompt").default(false).helpGroup("SAFETY & MODE:"),
  );

  // The flag is a bridge: core read sites (engine probe, page-cache drop)
  // check SWEEP_COLD so a TUI rescan honors it without plumbing through
  // every layer.
  program.hook("preAction", (thisCommand, actionCommand) => {
    const output = actionCommand.optsWithGlobals<{ json?: boolean; jsonStream?: boolean }>();
    setFatalErrorJsonMode(
      Boolean(
        output.json || output.jsonStream || ["plan", "schema"].includes(actionCommand.name()),
      ),
    );
    if (thisCommand.opts<{ cold?: boolean }>().cold === true) {
      process.env.SWEEP_COLD = "1";
    }
  });

  addCleanAction(program, true);

  addCleanAction(
    program
      .command("clean")
      .description("Clean artifacts with confirmation (alias for default action)"),
  );

  program
    .command("scan")
    .description("Scan a directory for cleanup candidates")
    .argument("[path]", "Directory to scan", ".")
    .option("--json-stream", "Emit NDJSON scan lifecycle events", false)
    .action(function (this: Command, pathArg: string) {
      void handleScan(
        pathArg,
        this.optsWithGlobals<CliOptions & { json?: boolean; jsonStream?: boolean }>(),
      );
    });

  program
    .command("status")
    .description("What could be freed now: sizes, idle projects, what is protected")
    .argument("[path]", "Directory to scan", ".")
    .action(function (this: Command, pathArg: string) {
      void handleStatus(pathArg, this.optsWithGlobals<CliOptions & { json?: boolean }>());
    });

  program
    .command("widget")
    .description("Bounded read-only summary for desktop widgets (with L4 cache)")
    .argument("[path]", "Directory to summarize", ".")
    .addOption(new Option("--view <view>", "Widget view").choices(["projects"]).default("projects"))
    .option("--json-stream", "Emit NDJSON widget progress and snapshot events", false)
    .option("--cache-only", "Read the cached widget snapshot without scanning", false)
    .option("--refresh", "Force a live scan and refresh the widget cache", false)
    .addOption(
      new Option(
        "--resource-profile <profile>",
        "Scan resource allowance (logical memory, not RSS)",
      )
        .choices(["balanced", "low-memory"])
        .default("low-memory"),
    )
    .option(
      "--timeout <duration>",
      "Hard wall-clock scan timeout (e.g. 45s, 2m)",
      (text: string) => {
        try {
          const ms = parseWidgetDuration(text);
          if (ms <= 0) throw new Error("timeout must be greater than 0");
          if (ms > 2_147_483_647) {
            throw new Error("timeout must not exceed 2147483647ms (Node.js timer limit)");
          }
          return ms;
        } catch (error) {
          throw new InvalidArgumentError((error as Error).message);
        }
      },
    )
    .option(
      "--stale-after <duration>",
      "Cache age threshold before marking stale (e.g. 60m, 2h)",
      (text: string) => {
        try {
          return parseWidgetDuration(text);
        } catch (error) {
          throw new InvalidArgumentError((error as Error).message);
        }
      },
    )
    .action(function (this: Command, pathArg: string) {
      const merged = this.optsWithGlobals<WidgetCliOptions>();
      const localProfileSource = this.getOptionValueSource("resourceProfile");
      const parentProfileSource = this.parent?.getOptionValueSource("resourceProfile");
      if (localProfileSource === "cli") {
        merged.resourceProfile = this.opts<WidgetCliOptions>().resourceProfile ?? "low-memory";
      } else if (parentProfileSource === "cli") {
        merged.resourceProfile = this.parent?.opts<CliOptions>().resourceProfile ?? "low-memory";
      } else {
        merged.resourceProfile = "low-memory";
      }
      void (overrides.handleWidget ?? handleWidget)(pathArg, merged);
    });

  program
    .command("plan")
    .description("Scan and emit a saved plan document")
    .argument("[path]", "Directory to scan", ".")
    .action(function (this: Command, pathArg: string) {
      void handlePlan(pathArg, this.optsWithGlobals<CliOptions>());
    });

  program
    .command("ui")
    .description("Interactive cleanup UI")
    .argument("[path]", "Directory to scan interactively", ".")
    .option("--trash", "Move candidates to .sweep-trash-<ts>/ instead of deleting", false)
    .addOption(
      new Option("--view <view>", "Start on the projects view or the full folder view")
        .choices(["projects", "full"])
        .default("projects"),
    )
    .addOption(
      new Option("--theme <theme>", "Colors: auto follows the terminal's background")
        .choices(["auto", "dark", "light"])
        .env("SWEEP_THEME"),
    )
    .action(function (this: Command, pathArg: string) {
      void handleUi(pathArg, this.optsWithGlobals<CliOptions>());
    });

  program
    .command("apply")
    .description("Apply a saved scan plan")
    .requiredOption("--plan <path>", "Path to a saved scan plan")
    .addOption(
      new Option(
        "--engine <backend>",
        "Apply engine: auto (default - rust when its binary is available), rust, or js",
      )
        .choices(["auto", "rust", "js"])
        .default("auto"),
    )
    .option("-n, --dry-run", "Preview the plan's deletions without making changes", false)
    .option("--trash", "Move candidates to .sweep-trash-<ts>/ instead of deleting", false)
    .option("--force-large", "Allow deletion exceeding maxSizeGB threshold", false)
    .option(
      "--allow-dangerous",
      "With --yes, allow dangerous items to be removed (each is listed first)",
      false,
    )
    .option("--json", "Emit JSON apply results", false)
    .action(function (this: Command) {
      const opts = this.optsWithGlobals<
        CliOptions & {
          plan: string;
          trash?: boolean;
          json?: boolean;
        }
      >();
      void handleApply(opts);
    });

  program
    .command("schema")
    .description("Export versioned plan, event, report and widget JSON Schemas without scanning")
    .action(async () => {
      try {
        writeJson({
          protocolVersion: PROTOCOL_VERSION,
          schemas: {
            scanPlan: SCAN_PLAN_SCHEMA,
            scanEvent: SCAN_EVENT_SCHEMA,
            applyReport: APPLY_REPORT_SCHEMA,
            shared: PROTOCOL_SHARED_SCHEMA,
            widgetSnapshot: WIDGET_SNAPSHOT_SCHEMA,
            widgetEvent: WIDGET_EVENT_SCHEMA,
            widgetCache: WIDGET_CACHE_SCHEMA,
          },
        });
        await drainStdout();
        exitWith(EXIT.OK);
      } catch (error) {
        handleFatalError(error);
      }
    });

  program
    .command("recover")
    .description("Inspect an apply journal without retrying or restoring operations")
    .requiredOption("--journal <path>", "Private apply journal to inspect")
    .option("--json", "Emit JSON recovery observations", false)
    .action(function (this: Command) {
      void handleRecover(this.optsWithGlobals<CliOptions & { journal: string; json?: boolean }>());
    });

  program
    .command("inspect")
    .description("Inspect a saved scan plan without applying it")
    .requiredOption("--plan <path>", "Path to a saved scan plan")
    .option("--json", "Emit the plan summary as JSON", false)
    .action(function (this: Command) {
      const opts = this.optsWithGlobals<
        CliOptions & {
          plan: string;
          json?: boolean;
        }
      >();
      void handleInspect(opts);
    });

  program
    .command("stats")
    .description("Show cleanup history and total reclaimed space")
    .option("--json", "Emit history as JSON", false)
    .action(function (this: Command) {
      const opts = this.optsWithGlobals<CliOptions & { json?: boolean }>();
      void handleStats(opts);
    });

  program
    .command("completions")
    .description("Print shell completion script (bash, zsh, or fish)")
    .argument("<shell>", "Shell to generate completions for: bash, zsh, or fish")
    .action(function (this: Command, shell: string) {
      const opts = this.optsWithGlobals<CliOptions>();
      void handleCompletions(shell, opts, this.parent ?? this);
    });

  program
    .command("init")
    .description("Look at a project and write a .sweeprc for what it holds")
    .argument("[path]", "Directory to initialize", ".")
    .option("-f, --force", "Overwrite an existing .sweeprc", false)
    .action(function (this: Command, pathArg: string) {
      const opts = this.optsWithGlobals<CliOptions & { force?: boolean }>();
      void handleInit({ ...opts, path: pathArg, force: opts.force ?? false });
    });

  program
    .command("doctor")
    .description("Check sweep environment, config, and dry-scan preview")
    .argument("[path]", "Directory to inspect", ".")
    .action(function (this: Command, pathArg: string) {
      const opts = this.optsWithGlobals<CliOptions & { json?: boolean }>();
      void handleDoctor({ ...opts, path: pathArg });
    });

  return program;
}
