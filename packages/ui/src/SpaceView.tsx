import { bold, fg, t, type MouseEvent } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import type { SpaceCategoryProgress, SpaceReport } from "@kitsunekode/sweep-protocol";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import { formatBytes, formatScanElapsed } from "@kitsunekode/sweep-display";
import type { ReactNode } from "react";
import { ScanMeter, StackBar } from "./Meter.js";
import type { FooterHint } from "./presentation.js";
import { categoryGlyph, resolveIconMode } from "./presentation.js";
import {
  moveSpaceCursor,
  orderedSpaceCategories,
  spaceCategorySentence,
  spaceListCategories,
  totalSpaceBytes,
  SPACE_DISK_CATEGORY,
  type SpaceListCategory,
} from "./space-model.js";
import { cellWidth, clipCells, padCells } from "./text-cells.js";
import { diskColors, type ThemeTokens } from "./theme.js";
import { Modal, ModalFooter } from "./widgets.js";

export interface SpaceViewProps {
  targetDir: string;
  report?: SpaceReport | undefined;
  progress?:
    | {
        scannedDirs: number;
        scannedFiles: number;
        skippedDirs: number;
        currentDir?: string | undefined;
        categories: SpaceCategoryProgress[];
      }
    | undefined;
  scanning: boolean;
  scanError?: string | undefined;
  unsupportedMessage?: string | undefined;
  tokens: ThemeTokens;
  cursor: number;
  detailOpen: boolean;
  showHelp: boolean;
  notice?: string | undefined;
  onCursor: (index: number) => void;
  onCursorDelta: (delta: number) => void;
  onCloseDetail: () => void;
  onCloseHelp: () => void;
  footer: ReactNode;
}

function compactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 10_000) return `${Math.round(count / 1000)}k`;
  return count.toLocaleString();
}

function targetLabel(targetDir: string, report: SpaceReport | undefined, width: number): string {
  const base = report?.scope === "home" ? "~" : sanitizeTerminalText(targetDir);
  const volume = report?.volume;
  const suffix = volume?.fsType
    ? ` (${report?.scope ?? "path"}, ${volume.fsType}${volume.totalBytes !== undefined ? ` ${formatBytes(volume.totalBytes)}` : ""})`
    : report
      ? ` (${report.scope})`
      : "";
  return clipCells(`${base}${suffix}`, Math.max(8, width), true);
}

function sizeLabel(category: SpaceListCategory, compact: boolean): string {
  if (!category.bytesKnown || category.bytes === undefined) return "unknown";
  const full = formatBytes(category.bytes);
  return compact ? full.replace(" ", "") : full;
}

function legendEntry(options: {
  category: SpaceListCategory;
  index: number;
  focused: boolean;
  width: number;
  compact: boolean;
  showBytes: boolean;
  tokens: ThemeTokens;
  color: string;
  glyph: string;
}) {
  const { category, focused, width, compact, showBytes, tokens, color, glyph } = options;
  const bytes = showBytes ? sizeLabel(category, compact) : "";
  const prefix = `${focused ? "›" : " "} ${glyph} `;
  const room = Math.max(5, width - cellWidth(prefix) - cellWidth(bytes) - (bytes ? 2 : 1));
  const label = padCells(clipCells(category.label, room), room);
  const text = bytes ? `${prefix}${label} ${bytes}` : `${prefix}${label}`;
  const labelText = focused ? bold(fg(tokens.text)(label)) : fg(tokens.textSecondary)(label);
  return {
    width: cellWidth(text),
    content: t`${fg(focused ? tokens.accent : tokens.textDim)(focused ? "›" : " ")} ${fg(color)(glyph)} ${labelText} ${fg(focused ? tokens.text : tokens.textMuted)(bytes)}`,
  };
}

function breakdownLines(category: SpaceListCategory, report: SpaceReport | undefined): string[] {
  const lines = [
    `In ${category.label}:`,
    `  ${compactCount(category.fileCount)} files · ${compactCount(category.nameCount)} names`,
  ];
  if (!category.bytesKnown) lines.push("  on-disk total unknown");
  if (report && !report.coverage.complete) lines.push("  partial scan: totals can be low");
  lines.push("  read-only · no queue or cleanup action");
  return lines;
}

function SpaceDetailModal({
  category,
  report,
  tokens,
  onClose,
}: {
  category: SpaceListCategory;
  report?: SpaceReport | undefined;
  tokens: ThemeTokens;
  onClose: () => void;
}) {
  const bytes =
    category.bytesKnown && category.bytes !== undefined ? formatBytes(category.bytes) : "unknown";
  const rows = [
    ["bytes", bytes],
    ["files", compactCount(category.fileCount)],
    ["names", compactCount(category.nameCount)],
    ["action", "read-only information only"],
    ["queued", "never - SpaceView cannot queue or delete"],
  ] as const;
  return (
    <Modal
      tokens={tokens}
      title={`${category.label} details`}
      width={64}
      footer={
        <ModalFooter tokens={tokens} actions={[{ key: "esc", label: "close", onPress: onClose }]} />
      }
    >
      <box flexDirection="column">
        {rows.map(([name, value]) => (
          <box key={name} height={1} flexDirection="row">
            <text content={padCells(name, 10)} fg={tokens.textDim} wrapMode="none" />
            <text content={value} fg={tokens.text} wrapMode="none" />
          </box>
        ))}
        <text content="" />
        <text
          content={spaceCategorySentence({ category, report, scanning: false, formatBytes })}
          fg={tokens.textSecondary}
          wrapMode="word"
        />
      </box>
    </Modal>
  );
}

function SpaceHelpModal({ tokens, onClose }: { tokens: ThemeTokens; onClose: () => void }) {
  const rows = [
    ["↑↓←→ / j k h l", "move across categories · wheel moves the cursor"],
    ["Home/End · g/G", "first / last category"],
    ["enter", "read-only category details"],
    ["esc", "close details, help, or cancel a scan"],
    ["r", "rescan"],
    ["t · m", "theme · pause activity"],
    ["q · ctrl-c", "quit"],
    ["space a s x d u c", "no cleanup action exists in SpaceView"],
  ] as const;
  return (
    <Modal
      tokens={tokens}
      title="Space keys"
      width={72}
      footer={
        <ModalFooter tokens={tokens} actions={[{ key: "esc", label: "close", onPress: onClose }]} />
      }
    >
      <box flexDirection="column">
        {rows.map(([keys, description]) => (
          <box key={keys} height={1} flexDirection="row">
            <text content={padCells(keys, 22)} fg={tokens.text} wrapMode="none" />
            <text content={description} fg={tokens.textSecondary} wrapMode="none" />
          </box>
        ))}
      </box>
    </Modal>
  );
}

export function spaceColumnsForWidth(terminalWidth: number): number {
  const usable = Math.max(20, Math.min(116, terminalWidth - 6));
  const framed = usable >= 48;
  const cardInner = Math.max(18, usable - (framed ? 2 : 0));
  return cardInner >= 72 ? 3 : cardInner >= 32 ? 2 : 1;
}

/** Read-only whole-disk storage card. It owns no selection, queue, plan, or apply state. */
export function SpaceView(props: SpaceViewProps) {
  const dimensions = useTerminalDimensions();
  const { tokens } = props;
  const metric = props.report?.metric ?? "allocated";
  const categories = orderedSpaceCategories(
    spaceListCategories(props.report, props.progress?.categories, metric),
  );
  const cursor = Math.max(0, Math.min(props.cursor, categories.length - 1));
  const focused = categories[cursor] ?? categories[0];
  const columns = spaceColumnsForWidth(dimensions.width);
  const usable = Math.max(20, Math.min(116, dimensions.width - 6));
  const framed = dimensions.height >= 18 && usable >= 48;
  const cardInner = Math.max(18, usable - (framed ? 2 : 0));
  const compactSizes = dimensions.width < 92;
  const showLegendBytes = cardInner >= 48;
  const isNoColor = Boolean(process.env.NO_COLOR);
  const iconMode = resolveIconMode();
  const disk = diskColors(tokens);
  const walked = totalSpaceBytes(categories);
  const volume = props.report?.volume;
  const headlineBytes = volume?.usedBytes ?? walked;
  const approximate = props.scanning || props.report?.coverage.complete === false;
  const headline =
    volume?.totalBytes !== undefined
      ? `${approximate ? "~" : ""}${formatBytes(headlineBytes)} of ${formatBytes(volume.totalBytes)} used`
      : `${approximate ? "~" : ""}${formatBytes(walked)} inside ${props.report?.scope === "home" ? "~" : sanitizeTerminalText(props.targetDir)}`;
  const free =
    volume?.availableBytes !== undefined ? `${formatBytes(volume.availableBytes)} free` : "";
  const status = props.unsupportedMessage
    ? "unavailable"
    : props.scanError
      ? "scan failed"
      : props.scanning
        ? `${compactCount(props.progress?.scannedFiles ?? 0)} files`
        : props.report
          ? props.report.coverage.complete
            ? `${compactCount(props.report.coverage.scannedFiles)} files in ${formatScanElapsed(props.report.elapsedMs)}`
            : "Partial scan"
          : "starting";
  const categoriesWithBytes = categories.filter((category) => (category.bytes ?? 0) > 0);
  const barTotal = Math.max(
    1,
    categoriesWithBytes.reduce((sum, category) => sum + (category.bytes ?? 0), 0),
  );
  const segments = categoriesWithBytes.map((category) => ({
    fraction: (category.bytes ?? 0) / barTotal,
    color: disk[SPACE_DISK_CATEGORY[category.id]],
    dim: category.id !== focused?.id,
  }));
  const colW = Math.max(12, Math.floor(cardInner / columns));
  const legendRows: SpaceListCategory[][] = [];
  for (let index = 0; index < categories.length; index += columns) {
    legendRows.push(categories.slice(index, index + columns));
  }
  const short = dimensions.height < 20;
  const sentence = focused
    ? spaceCategorySentence({
        category: focused,
        report: props.report,
        scanning: props.scanning,
        formatBytes,
      })
    : "";
  const notice = props.scanError ?? props.unsupportedMessage ?? props.notice ?? "";
  const brandWidth = Math.max(8, cardInner - cellWidth(status) - cellWidth(free) - 4);

  return (
    <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1}>
      <box
        width={usable}
        flexDirection="column"
        flexShrink={0}
        backgroundColor={framed ? tokens.surface : tokens.bg}
        paddingLeft={framed ? 1 : 0}
        paddingRight={framed ? 1 : 0}
      >
        <box height={1} width={cardInner} flexDirection="row" justifyContent="space-between">
          <text
            content={t`${bold(fg(tokens.accent)("◆ sweep"))}  ${fg(tokens.textSecondary)(targetLabel(props.targetDir, props.report, Math.max(8, brandWidth - 9)))}`}
            wrapMode="none"
          />
          <text
            content={t`${fg(props.scanning ? tokens.info : props.scanError ? tokens.warning : tokens.textSecondary)(status)}${free ? fg(tokens.textDim)(`  ${free}`) : ""}`}
            wrapMode="none"
          />
        </box>
        <box height={1} width={cardInner} flexDirection="row" justifyContent="space-between">
          <text content={t`${bold(fg(tokens.text)(headline))}`} wrapMode="none" />
          {!props.scanning && props.report ? (
            <text content={t`${fg(tokens.textDim)(props.report.metric)}`} wrapMode="none" />
          ) : null}
        </box>
        {props.scanning && categoriesWithBytes.length === 0 ? (
          <ScanMeter
            width={cardInner}
            fill={tokens.info}
            track={tokens.meterTrack}
            background={framed ? tokens.surface : tokens.bg}
          />
        ) : (
          <StackBar
            width={cardInner}
            segments={segments}
            trackColor={tokens.meterTrack}
            dimColor={tokens.textDim}
            background={framed ? tokens.surface : tokens.bg}
            isNoColor={isNoColor}
            variant="dots"
          />
        )}
        <text content="" />
        <box
          flexDirection="column"
          onMouseScroll={(event: MouseEvent) => {
            const direction = event.scroll?.direction;
            if (direction === "up") props.onCursorDelta(-1);
            else if (direction === "down") props.onCursorDelta(1);
          }}
        >
          {legendRows.map((row, rowIndex) => (
            <box key={rowIndex} height={1} width={cardInner} flexDirection="row">
              {row.map((category) => {
                const index = categories.findIndex((entry) => entry.id === category.id);
                const focusedEntry = index === cursor;
                const entry = legendEntry({
                  category,
                  index,
                  focused: focusedEntry,
                  width: colW,
                  compact: compactSizes,
                  showBytes: showLegendBytes,
                  tokens,
                  color: disk[SPACE_DISK_CATEGORY[category.id]],
                  glyph: categoryGlyph(SPACE_DISK_CATEGORY[category.id], iconMode, isNoColor),
                });
                return (
                  <box
                    key={category.id}
                    width={colW}
                    height={1}
                    backgroundColor={
                      focusedEntry ? tokens.selectionSoftBg : framed ? tokens.surface : tokens.bg
                    }
                    onMouseDown={() => props.onCursor(index)}
                  >
                    <text content={entry.content} width={colW} wrapMode="none" />
                  </box>
                );
              })}
            </box>
          ))}
        </box>
        {!short && dimensions.width >= 92 && focused ? (
          <>
            <text content="" />
            {breakdownLines(focused, props.report).map((line, index) => (
              <text
                key={line}
                content={line}
                fg={index === 0 ? tokens.textSecondary : tokens.textDim}
                width={cardInner}
                wrapMode="none"
              />
            ))}
          </>
        ) : null}
        <text
          content={t`${fg(tokens.border)("─".repeat(Math.max(8, cardInner)))}`}
          wrapMode="none"
        />
        <text
          content={sentence}
          fg={props.scanError || props.unsupportedMessage ? tokens.warning : tokens.textSecondary}
          width={cardInner}
          wrapMode="word"
        />
      </box>
      <box flexGrow={1} minHeight={0} flexDirection="column" justifyContent="flex-end">
        {props.scanning && props.progress?.currentDir && dimensions.height >= 18 ? (
          <text
            content={clipCells(
              `scanning ${sanitizeTerminalText(props.progress.currentDir)}`,
              usable,
            )}
            fg={tokens.textDim}
            width={usable}
            wrapMode="none"
          />
        ) : null}
        <text
          content={notice}
          fg={props.scanError || props.unsupportedMessage ? tokens.warning : tokens.textSecondary}
          width={usable}
          wrapMode="word"
        />
        <box height={1} flexShrink={0} flexDirection="row">
          {props.footer}
        </box>
      </box>
      {props.detailOpen && focused ? (
        <SpaceDetailModal
          category={focused}
          report={props.report}
          tokens={tokens}
          onClose={props.onCloseDetail}
        />
      ) : null}
      {props.showHelp ? <SpaceHelpModal tokens={tokens} onClose={props.onCloseHelp} /> : null}
    </box>
  );
}

export function spaceFooterHints(width: number, scanning: boolean): FooterHint[] {
  const compact = width < 72;
  return [
    { key: "↑↓←→", label: "category" },
    { key: "enter", label: "details", press: { name: "return" }, next: true },
    { key: "r", label: scanning ? "scanning" : "rescan", press: { name: "r" }, disabled: scanning },
    ...(compact ? [] : [{ key: "t", label: "theme", press: { name: "t" } } as FooterHint]),
    { key: "?", label: "keys", press: { name: "?" } },
    { key: "q", label: "quit", press: { name: "q" } },
  ];
}

export { moveSpaceCursor };
