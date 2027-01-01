import type { ReactNode } from "react";
import type { ThemeTokens } from "./theme.js";
import { cellWidth, clipCells } from "./text-cells.js";

/** The first wording that fits, or the last one clipped. */
export function fitWording(wordings: readonly string[], width: number): string {
  return (
    wordings.find((wording) => cellWidth(wording) <= width) ??
    clipCells(wordings.at(-1) ?? "", width)
  );
}

/** `No artifacts match "query".`, shortening the query before the sentence. */
export function noMatchWording(noun: string, query: string, width: number): string {
  const sentence = (shown: string) => `No ${noun} match "${shown}".`;
  const room = width - cellWidth(sentence(""));
  if (room >= Math.min(8, cellWidth(query))) return sentence(clipCells(query, room));
  return fitWording([`No ${noun} match.`, "No matches"], width);
}

/**
 * A centred notice whose lines never share a row. Text in a flex column is
 * squeezed below its wrapped height when the pane is short, and then paints
 * over its neighbour. Here every child keeps its height and the spare rows
 * live in the spacers, so a short pane clips from the bottom: put the line
 * that matters most first.
 */
export function NoticeColumn({ children }: { children: ReactNode }) {
  return (
    <box flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" alignItems="center">
      <box flexGrow={1} flexBasis={0} />
      {children}
      <box flexGrow={1} flexBasis={0} />
    </box>
  );
}

export function EmptyNotice({
  tokens,
  message,
  hint,
  width,
}: {
  tokens: ThemeTokens;
  message: string;
  /** Wordings of the way out, longest first. */
  hint: readonly string[];
  width: number;
}) {
  return (
    <NoticeColumn>
      <text
        content={clipCells(message, width)}
        fg={tokens.textMuted}
        wrapMode="none"
        height={1}
        flexShrink={0}
      />
      <text
        content={fitWording(hint, width)}
        fg={tokens.textDim}
        wrapMode="none"
        height={1}
        flexShrink={0}
      />
    </NoticeColumn>
  );
}
