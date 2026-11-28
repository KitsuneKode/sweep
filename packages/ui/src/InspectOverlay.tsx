import { bold, fg, type StyledText, t } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import type { ScanCandidate } from "@kitsunekode/sweep-protocol";
import { sanitizeTerminalText } from "@kitsunekode/sweep-protocol";
import { formatBytes } from "@kitsunekode/sweep-display";
import { categoryGlyph, relativePath, riskGlyph } from "./presentation.js";
import { rebuildFor } from "./project-details.js";
import { costColors, type ThemeTokens } from "./theme.js";
import { cellWidth } from "./text-cells.js";
import { Modal, ModalFooter } from "./widgets.js";

/**
 * Per-candidate detail - the "why" behind a row. Reasons, entry type and the
 * full (sanitized) path never fit the list row; the list is for triage, this
 * is for trust. It reuses the same rebuild-cost language as Projects view so
 * an artifact means the same thing in both places.
 */
export function InspectOverlay({
  tokens,
  candidate,
  queued,
  targetDir,
  onClose,
  onReview,
  onToggleQueue,
}: {
  tokens: ThemeTokens;
  candidate: ScanCandidate;
  queued: boolean;
  targetDir: string;
  onClose: () => void;
  onReview: () => void;
  onToggleQueue?: () => void;
}) {
  const { width, height } = useTerminalDimensions();
  const compact = width < 48;
  const rel = relativePath(targetDir, candidate.path);
  const riskColor = {
    safe: tokens.positive,
    caution: tokens.warning,
    dangerous: tokens.danger,
    blocked: tokens.blocked,
  }[candidate.riskTier];
  const rebuild = rebuildFor(candidate.kind, candidate.projectRoot ?? targetDir, candidate.name);
  const costColor = costColors(tokens)[rebuild.cost];
  const blocked = candidate.riskTier === "blocked";
  const size = `${candidate.bytesKnown === false ? "~" : ""}${formatBytes(candidate.estimatedBytes)}`;
  const cardInner = Math.max(20, Math.min(64, width - 2) - 8);
  const name = sanitizeTerminalText(candidate.name);
  const headerLeftWidth = 4 + cellWidth(name);
  const sizeGap = Math.max(1, cardInner - headerLeftWidth - cellWidth(size));

  const field = (label: string, value: string | StyledText) => (
    <box flexDirection={compact ? "column" : "row"} width="100%" flexShrink={0} gap={1}>
      <text content={t`${fg(tokens.textDim)(label.padEnd(12))}`} wrapMode="none" />
      {typeof value === "string" ? (
        <text
          content={t`${fg(tokens.text)(value)}`}
          flexGrow={1}
          flexShrink={1}
          minWidth={0}
          wrapMode="word"
        />
      ) : (
        <text content={value} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="word" />
      )}
    </box>
  );

  return (
    <Modal
      tokens={tokens}
      title="Artifact details"
      width={64}
      height={Math.min(22, Math.max(8, height - 2))}
      footer={
        <ModalFooter
          tokens={tokens}
          actions={[
            {
              key: "space",
              label: queued ? "unqueue" : "queue",
              disabled: blocked || !onToggleQueue,
              onPress: onToggleQueue,
            },
            {
              key: "x",
              label: width < 44 ? "remove…" : "review removal",
              tone: "danger",
              disabled: blocked,
              onPress: onReview,
            },
            { key: "esc", label: "close", onPress: onClose },
          ]}
        />
      }
    >
      <box flexDirection="column">
        <text
          content={t`${fg(riskColor)(riskGlyph[candidate.riskTier])} ${fg(costColor)(categoryGlyph(rebuild.cost))} ${bold(fg(tokens.text)(name))}${fg(tokens.textDim)(" ".repeat(sizeGap))}${bold(fg(tokens.text)(size))}`}
          wrapMode="none"
        />
        {candidate.bytesKnown === false ? (
          <text
            content="~ partial estimate · an unreadable subtree is not fully counted"
            fg={tokens.warning}
            wrapMode="word"
          />
        ) : null}
        <text content="" />
        {field("root", sanitizeTerminalText(targetDir))}
        {field("path", sanitizeTerminalText(rel.length > 0 ? rel : candidate.name))}
        {field(
          "size",
          `${size}${candidate.bytesKnown === false ? " (partial - unreadable subtree)" : ""}`,
        )}
        {field("rebuilds via", rebuild.how)}
        {field(
          "risk",
          t`${fg(riskColor)(candidate.riskTier)}${queued ? fg(tokens.accent)(" · queued") : ""}${fg(tokens.textDim)(` · matched by ${candidate.name}`)}`,
        )}
        {field(
          "type",
          candidate.isSymlink
            ? `${candidate.entryType} (link only, target never scanned)`
            : candidate.entryType,
        )}
        {blocked ? (
          <box width="100%" flexShrink={0} backgroundColor={tokens.surfaceInset} paddingX={1}>
            <text
              content={t`${fg(tokens.blocked)("⊘ blocked")}${fg(tokens.textSecondary)(" — cannot be queued or removed by sweep")}`}
              wrapMode="word"
            />
          </box>
        ) : null}
        <text
          content={
            candidate.isSymlink
              ? "Only the link is removed. Its destination stays."
              : `Check that you can recreate these contents before removing them; ${rebuild.how} brings them back.`
          }
          fg={tokens.textSecondary}
          wrapMode="word"
        />
        {candidate.reasons.length > 0 ? (
          <>
            <text content="" />
            <text content={t`${fg(tokens.textDim)("why it was flagged:")}`} wrapMode="none" />
            {candidate.reasons.map((reason) => (
              <text
                key={reason}
                content={t`  ${fg(tokens.textDim)("·")} ${fg(tokens.textSecondary)(sanitizeTerminalText(reason))}`}
                wrapMode="word"
              />
            ))}
          </>
        ) : null}
      </box>
    </Modal>
  );
}
