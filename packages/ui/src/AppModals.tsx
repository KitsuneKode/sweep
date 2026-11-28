import type { ProjectSweeprcDelta } from "@kitsunekode/sweep-core/config";
import { bg, bold, fg, t } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import type { ActionMenuCommand } from "./action-menu.js";
import type { ThemeTokens } from "./theme.js";
import { cellWidth, clipWords } from "./text-cells.js";
import { Modal, ModalFooter } from "./widgets.js";

export interface ConfigSaveState {
  path: string;
  delta: ProjectSweeprcDelta;
  revision: string;
}

export interface FolderInfoState {
  path: string;
  count: number;
  queued: number;
  scanning: boolean;
}

export function FolderInfoModal({
  tokens,
  folderInfo,
  onClose,
}: {
  tokens: ThemeTokens;
  folderInfo: FolderInfoState;
  onClose: () => void;
}) {
  return (
    <Modal
      tokens={tokens}
      title="Folder details"
      width={64}
      footer={
        <ModalFooter tokens={tokens} actions={[{ key: "esc", label: "close", onPress: onClose }]} />
      }
    >
      <text content={sanitizeTerminalText(folderInfo.path)} wrapMode="char" fg={tokens.text} />
      <text
        content={`${folderInfo.count} items in this view · ${folderInfo.queued} queued here`}
        fg={tokens.textSecondary}
        wrapMode="word"
      />
      <text
        content="Folder, search and risk filters determine this view. Browsing does not change your queue."
        fg={tokens.textMuted}
        wrapMode="word"
      />
      {folderInfo.scanning ? (
        <text
          content="Scan is running; these are a snapshot of discovered items."
          fg={tokens.warning}
          wrapMode="word"
        />
      ) : null}
    </Modal>
  );
}

export function PatternInfoModal({
  tokens,
  pattern,
  onClose,
}: {
  tokens: ThemeTokens;
  pattern: string;
  onClose: () => void;
}) {
  return (
    <Modal
      tokens={tokens}
      title="Pattern details"
      width={60}
      footer={
        <ModalFooter tokens={tokens} actions={[{ key: "esc", label: "close", onPress: onClose }]} />
      }
    >
      <text content={sanitizeTerminalText(pattern)} fg={tokens.text} wrapMode="word" />
      <text
        content="Matches artifact names inside the scanned tree."
        fg={tokens.textMuted}
        wrapMode="word"
      />
    </Modal>
  );
}

export function ConfigSaveModal({
  tokens,
  configSave,
  canConfirm,
  onConfirm,
  onCancel,
}: {
  tokens: ThemeTokens;
  configSave: ConfigSaveState;
  canConfirm: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      tokens={tokens}
      title="Save cleanup patterns?"
      width={60}
      footer={
        <ModalFooter
          tokens={tokens}
          actions={[
            {
              key: "y",
              label: "save patterns",
              primary: true,
              disabled: !canConfirm,
              onPress: onConfirm,
            },
            { key: "n / esc", label: "cancel", onPress: onCancel },
          ]}
        />
      }
    >
      <text content={sanitizeTerminalText(configSave.path)} fg={tokens.text} wrapMode="word" />
      <text
        content="Updates patterns and disabledPatterns only. Other settings are kept."
        fg={tokens.textMuted}
        wrapMode="word"
      />
      <text content="Extra patterns:" fg={tokens.text} />
      {configSave.delta.patterns.length ? (
        configSave.delta.patterns.map((pattern) => (
          <text
            key={`on-${pattern}`}
            content={sanitizeTerminalText(pattern)}
            fg={tokens.textSecondary}
            wrapMode="word"
          />
        ))
      ) : (
        <text content="None; built-in defaults remain." fg={tokens.textSecondary} />
      )}
      <text content="Disabled defaults:" fg={tokens.text} />
      {configSave.delta.disabledPatterns.length ? (
        configSave.delta.disabledPatterns.map((pattern) => (
          <text
            key={`off-${pattern}`}
            content={sanitizeTerminalText(pattern)}
            fg={tokens.textSecondary}
            wrapMode="word"
          />
        ))
      ) : (
        <text content="None." fg={tokens.textSecondary} />
      )}
      {!canConfirm ? (
        <text content="Resize to 40 columns and 12 rows to review." fg={tokens.warning} />
      ) : null}
    </Modal>
  );
}

function actionSection(label: string): "queue" | "navigate" {
  return /^(Review queue|Inspect current item|Review removal|Queue |Clear queue|Clear whole queue)/.test(
    label,
  )
    ? "queue"
    : "navigate";
}

/**
 * Keep a trailing parenthesized count/byte tally whole. If the row is narrow,
 * the words before it shrink; the tally itself is never cut through a number.
 */
function fitActionLabel(label: string, width: number): string {
  if (cellWidth(label) <= width) return label;
  const match = /^(.*?)(\s+\([^()]*\))$/.exec(label);
  if (match) {
    const head = match[1] ?? "";
    const tally = match[2] ?? "";
    const headWidth = width - cellWidth(tally);
    if (headWidth >= 8) return `${clipWords(head, headWidth)}${tally}`;
  }
  return clipWords(label, width);
}

function actionKeycap(shortcut: string, active: boolean, tokens: ThemeTokens) {
  if (shortcut.length === 0) return fg(tokens.textDim)("   ");
  return bg(active ? tokens.selectionSoftBg : tokens.controlBg)(
    fg(active ? tokens.text : tokens.textSecondary)(` ${shortcut} `),
  );
}

export function ActionMenuModal({
  tokens,
  query,
  fits,
  cursor,
  top,
  pageSize,
  commands,
  onInput,
  onMovePage,
  onRunCommand,
  onClose,
}: {
  tokens: ThemeTokens;
  query: string;
  fits: boolean;
  cursor: number;
  top: number;
  pageSize: number;
  commands: readonly ActionMenuCommand[];
  onInput: (value: string) => void;
  onMovePage: (direction: -1 | 1) => void;
  onRunCommand: (index: number) => void;
  onClose: () => void;
}) {
  const { width: screenWidth } = useTerminalDimensions();
  const cardWidth = Math.max(28, Math.min(62, screenWidth - 2));
  const inner = Math.max(18, cardWidth - (cardWidth < 44 ? 6 : 8));
  const page = commands.slice(top, top + pageSize);
  type Row =
    | { kind: "header"; label: string }
    | { kind: "command"; command: ActionMenuCommand; index: number };
  const rows: Row[] = [];
  let lastSection = "";
  page.forEach((command, offset) => {
    const index = top + offset;
    const section = command.disabled
      ? "UNAVAILABLE"
      : actionSection(command.label) === "queue"
        ? "QUEUE"
        : "NAVIGATE & VIEW";
    if (section !== lastSection) {
      rows.push({ kind: "header", label: section });
      lastSection = section;
    }
    rows.push({ kind: "command", command, index });
  });

  return (
    <Modal
      tokens={tokens}
      title="Actions"
      width={62}
      height={22}
      footer={
        <ModalFooter
          tokens={tokens}
          actions={[
            { key: "↑↓", label: "move", disabled: !fits },
            { key: "enter", label: "run", primary: true, disabled: !fits },
            {
              key: "PgUp/Dn",
              label: "page",
              disabled: !fits || commands.length <= pageSize,
              onPress: () => onMovePage(1),
            },
            { key: "esc", label: "close", onPress: onClose },
          ]}
        />
      }
    >
      {fits ? (
        <box flexDirection="row" width="100%" height={1} flexShrink={0}>
          <text content={t`${fg(tokens.accent)("/")} `} wrapMode="none" />
          <input
            focused
            value={query}
            maxLength={128}
            placeholder="Type an action or shortcut…"
            backgroundColor={tokens.surfaceInset}
            focusedBackgroundColor={tokens.surfaceInset}
            textColor={tokens.text}
            cursorColor={tokens.accent}
            onInput={onInput}
            flexGrow={1}
            minWidth={1}
          />
          <text
            content={
              commands.length === 0
                ? "no matches"
                : `${top + 1}–${Math.min(commands.length, top + pageSize)} of ${commands.length}`
            }
            fg={tokens.textMuted}
            wrapMode="none"
          />
        </box>
      ) : (
        <text content="Resize the terminal to use actions." fg={tokens.textMuted} wrapMode="word" />
      )}
      {fits && commands.length === 0 ? (
        <text
          content="No matching actions. Clear the search to try again."
          fg={tokens.textMuted}
          wrapMode="word"
        />
      ) : null}
      {fits
        ? rows.map((row) => {
            if (row.kind === "header") {
              return (
                <text
                  key={`h-${row.label}`}
                  content={t`${bold(fg(tokens.textDim)(row.label))}`}
                  wrapMode="none"
                />
              );
            }
            const { command, index } = row;
            const active = cursor === index;
            const cap = command.shortcut;
            const capWidth = cellWidth(cap) + 2;
            const prefixWidth = 2;
            const labelWidth = Math.max(4, inner - capWidth - prefixWidth - 2);
            const label = fitActionLabel(command.label, labelWidth);
            const gap = Math.max(1, inner - prefixWidth - cellWidth(label) - capWidth);
            const labelColor = command.disabled
              ? tokens.textDim
              : active
                ? tokens.selectionText
                : tokens.textSecondary;
            return (
              <box
                key={`${command.label}-${index}`}
                width="100%"
                height={1}
                flexShrink={0}
                backgroundColor={active ? tokens.selectionBg : tokens.surface}
                onMouseDown={() => {
                  if (!command.disabled) onRunCommand(index);
                }}
              >
                <text
                  content={t`${fg(active ? tokens.accent : tokens.textDim)(active ? "› " : "  ")}${
                    command.disabled
                      ? fg(labelColor)(label)
                      : active
                        ? bold(fg(labelColor)(label))
                        : fg(labelColor)(label)
                  }${fg(tokens.textDim)(" ".repeat(gap))}${actionKeycap(cap, active, tokens)}`}
                  wrapMode="none"
                />
              </box>
            );
          })
        : null}
    </Modal>
  );
}

export function UnavailableItemModal({
  tokens,
  onClose,
}: {
  tokens: ThemeTokens;
  onClose?: () => void;
}) {
  return (
    <Modal
      tokens={tokens}
      title="Item unavailable"
      width={60}
      footer={
        <ModalFooter
          tokens={tokens}
          actions={[{ key: "n / esc", label: "close", onPress: onClose }]}
        />
      }
    >
      <text
        content="The reviewed artifact is no longer present. Nothing will be removed."
        fg={tokens.text}
        wrapMode="word"
      />
    </Modal>
  );
}

export function ScanErrorModal({
  tokens,
  message,
  onRetry,
  onDismiss,
  onQuit,
}: {
  tokens: ThemeTokens;
  message: string;
  onRetry?: () => void;
  onDismiss?: () => void;
  onQuit?: () => void;
}) {
  return (
    <Modal
      tokens={tokens}
      title="Scan failed"
      titleColor={tokens.danger}
      width={60}
      footer={
        <ModalFooter
          tokens={tokens}
          actions={[
            { key: "r", label: "retry scan", primary: true, onPress: onRetry },
            { key: "esc", label: "dismiss", onPress: onDismiss },
            { key: "q", label: "quit", onPress: onQuit },
          ]}
        />
      }
    >
      <text
        // Engine errors arrive prefixed ("error: ...") - redundant inside a
        // dialog already titled "Scan failed".
        content={sanitizeTerminalText(message.replace(/^[Ee]rror:\s*/, ""))}
        fg={tokens.text}
        wrapMode="word"
      />
    </Modal>
  );
}
