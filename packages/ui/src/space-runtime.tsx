import { scanSpace } from "@kitsunekode/sweep-core/space";
import type {
  ResourceProfile,
  SpaceCategoryProgress,
  SpaceMetric,
  SpaceReport,
} from "@kitsunekode/sweep-protocol";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import type { KeyEvent } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { KeyHints } from "./KeyHints.js";
import { isQuitChord } from "./keymap.js";
import { MotionContext, motionEnabledFromEnvironment } from "./motion.js";
import type { SweepUiOutcome } from "./outcome.js";
import { noteCtrlCHandled, openUiSession } from "./runtime.js";
import { moveSpaceCursor, spaceColumnsForWidth, spaceFooterHints, SpaceView } from "./SpaceView.js";
import { UiErrorBoundary } from "./UiErrorBoundary.js";
import { cycleThemeMode, resolveTheme, type ThemeMode } from "./theme.js";

export interface SpaceScanProgress {
  scannedDirs: number;
  scannedFiles: number;
  skippedDirs: number;
  currentDir?: string | undefined;
  categories: SpaceCategoryProgress[];
}

export type SpaceScanner = (
  targetDir: string,
  options: {
    metric?: SpaceMetric;
    resourceProfile?: ResourceProfile;
    signal: AbortSignal;
    onProgress?: (progress: SpaceScanProgress) => void;
  },
) => Promise<SpaceReport>;

export interface SpaceAppProps {
  targetDir: string;
  onDone: (outcome: SweepUiOutcome) => void;
  scanner?: SpaceScanner | undefined;
  unsupportedMessage?: string | undefined;
  metric?: SpaceMetric | undefined;
  resourceProfile?: ResourceProfile | undefined;
  initialTheme?: ThemeMode | undefined;
  terminalBackground?: string | null | undefined;
}

const READ_ONLY_NOTICE = "Space is read-only here; nothing is queued, planned, or removed.";

/** Stateful read-only Space session: live scan in, category cursor out; no queue/apply machinery exists here. */
export function SpaceApp({
  targetDir,
  onDone,
  scanner = scanSpace,
  unsupportedMessage,
  metric,
  resourceProfile,
  initialTheme = "auto",
  terminalBackground,
}: SpaceAppProps) {
  const [themeMode, setThemeMode] = useState<ThemeMode>(initialTheme);
  const tokens = resolveTheme(themeMode, terminalBackground);
  const [motionEnabled, setMotionEnabled] = useState(() => motionEnabledFromEnvironment());
  const [report, setReport] = useState<SpaceReport | undefined>();
  const [progress, setProgress] = useState<SpaceScanProgress | undefined>();
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [cursor, setCursor] = useState(1); // Developer is the second fixed taxonomy row entry.
  const [detailOpen, setDetailOpen] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [generation, setGeneration] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const scanningRef = useRef(false);
  scanningRef.current = scanning;
  const detailOpenRef = useRef(false);
  detailOpenRef.current = detailOpen;
  const showHelpRef = useRef(false);
  showHelpRef.current = showHelp;

  useEffect(() => {
    if (unsupportedMessage) return;
    const controller = new AbortController();
    abortRef.current = controller;
    let active = true;
    setScanning(true);
    setScanError(undefined);
    setNotice(undefined);
    setProgress(undefined);
    scanner(targetDir, {
      signal: controller.signal,
      ...(metric ? { metric } : {}),
      ...(resourceProfile ? { resourceProfile } : {}),
      onProgress: (next) => {
        if (active && !controller.signal.aborted) setProgress(next);
      },
    })
      .then((nextReport) => {
        if (!active || controller.signal.aborted) return;
        setReport(nextReport);
        setScanning(false);
      })
      .catch((error) => {
        if (!active) return;
        setScanning(false);
        if (controller.signal.aborted) {
          setNotice("scan cancelled · r rescans");
          return;
        }
        setScanError(sanitizeTerminalText(error instanceof Error ? error.message : String(error)));
      });
    return () => {
      active = false;
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
    };
  }, [scanner, targetDir, generation, unsupportedMessage, metric, resourceProfile]);

  const columnsForWidth = () => spaceColumnsForWidth(process.stdout.columns ?? 80);
  const move = useCallback((key: "up" | "down" | "left" | "right" | "home" | "end") => {
    setCursor((current) => moveSpaceCursor(current, key, 11, columnsForWidth()));
    setDetailOpen(false);
  }, []);

  const rescan = useCallback(() => {
    if (scanningRef.current) {
      setNotice("scan already running · esc cancels it");
      return;
    }
    setReport(undefined);
    setGeneration((value) => value + 1);
  }, []);

  useKeyboard((key: KeyEvent) => {
    if (isQuitChord(key)) {
      noteCtrlCHandled();
      abortRef.current?.abort();
      onDone({ type: "abort" });
      return;
    }
    if (showHelpRef.current) {
      if (key.name === "escape" || key.name === "q" || key.name === "?") setShowHelp(false);
      return;
    }
    if (detailOpenRef.current) {
      if (
        key.name === "escape" ||
        key.name === "q" ||
        key.name === "return" ||
        key.name === "enter"
      ) {
        if (key.name === "q") {
          abortRef.current?.abort();
          onDone({ type: "abort" });
        } else {
          setDetailOpen(false);
        }
      }
      return;
    }
    if (key.name === "escape") {
      if (scanningRef.current) {
        abortRef.current?.abort();
        setScanning(false);
        setNotice("scan cancelled · r rescans");
      } else {
        setNotice("nothing to unwind - q or ctrl-c quits");
      }
      return;
    }
    if (key.name === "q") {
      abortRef.current?.abort();
      onDone({ type: "abort" });
      return;
    }
    if (key.name === "?") {
      setShowHelp(true);
      return;
    }
    if (key.name === "return" || key.name === "enter") {
      setDetailOpen(true);
      return;
    }
    if (key.name === "r") {
      if (!unsupportedMessage) rescan();
      else setNotice("Space is unavailable on this platform.");
      return;
    }
    if (key.name === "t") {
      setThemeMode((mode) => cycleThemeMode(mode));
      return;
    }
    if (key.name === "m") {
      setMotionEnabled((value) => !value);
      return;
    }
    if (
      ["space", "a", "s", "x", "d", "u", "c"].includes(key.name ?? "") &&
      !key.ctrl &&
      !key.meta
    ) {
      setNotice(READ_ONLY_NOTICE);
      return;
    }
    if (key.name === "up" || key.name === "k") move("up");
    else if (key.name === "down" || key.name === "j") move("down");
    else if (key.name === "left" || key.name === "h") move("left");
    else if (key.name === "right" || key.name === "l") move("right");
    else if (key.name === "home" || key.name === "g") move("home");
    else if (key.name === "end" || key.name === "G" || (key.name === "g" && key.shift)) move("end");
  });

  const footer = (
    <KeyHints
      hints={spaceFooterHints(process.stdout.columns ?? 80, scanning)}
      tokens={tokens}
      onPress={(pressed) => {
        if (pressed.name === "return") setDetailOpen(true);
        else if (pressed.name === "r") rescan();
        else if (pressed.name === "t") setThemeMode((mode) => cycleThemeMode(mode));
        else if (pressed.name === "?") setShowHelp(true);
        else if (pressed.name === "q") {
          abortRef.current?.abort();
          onDone({ type: "abort" });
        }
      }}
    />
  );

  return (
    <MotionContext.Provider value={motionEnabled}>
      <SpaceView
        targetDir={targetDir}
        report={report}
        progress={progress}
        scanning={scanning}
        scanError={scanError}
        unsupportedMessage={unsupportedMessage}
        tokens={tokens}
        cursor={cursor}
        detailOpen={detailOpen}
        showHelp={showHelp}
        notice={notice}
        onCursor={(index) => {
          setCursor(index);
          setDetailOpen(false);
        }}
        onCursorDelta={(delta) => {
          setCursor((current) => Math.max(0, Math.min(10, current + delta)));
          setDetailOpen(false);
        }}
        onCloseDetail={() => setDetailOpen(false)}
        onCloseHelp={() => setShowHelp(false)}
        footer={footer}
      />
    </MotionContext.Provider>
  );
}

export interface SweepSpaceUiOptions {
  targetDir: string;
  unsupportedMessage?: string | undefined;
  metric?: SpaceMetric | undefined;
  resourceProfile?: ResourceProfile | undefined;
  theme?: ThemeMode | undefined;
  scanner?: SpaceScanner | undefined;
}

/** Open the independent read-only Space session. It shares only terminal/runtime chrome with cleanup views. */
export async function runSweepSpaceUi(options: SweepSpaceUiOptions): Promise<SweepUiOutcome> {
  const session = await openUiSession();
  try {
    session.root.render(
      <UiErrorBoundary onError={session.viewFailed}>
        <SpaceApp
          targetDir={options.targetDir}
          unsupportedMessage={options.unsupportedMessage}
          metric={options.metric}
          resourceProfile={options.resourceProfile}
          initialTheme={options.theme ?? "auto"}
          terminalBackground={session.terminalBackground}
          scanner={options.scanner}
          onDone={session.finish}
        />
      </UiErrorBoundary>,
    );
  } catch (error) {
    session.viewFailed(error);
  }
  return session.done;
}
