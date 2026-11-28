import { bold, fg, t } from "@opentui/core";
import { keycap } from "./presentation.js";
import type { ThemeTokens } from "./theme.js";
import { Modal } from "./widgets.js";

/** A help row: keycap + what it does. Sections break on `keys === null`. */
type HelpRow = readonly [keys: string | null, description: string];

const HELP_MOVE: ReadonlyArray<HelpRow> = [
  [null, "move"],
  ["↑↓ / j k", "cursor · wheel scrolls"],
  ["Home/End · g/G", "first / last row"],
  ["PgUp/PgDn · ctrl-u/d", "page up · down"],
  ["←/→ · h/l", "fold · open a group or project"],
  ["w · e", "collapse all · expand all"],
];

const HELP_QUEUE: ReadonlyArray<HelpRow> = [
  [null, "queue"],
  ["space", "queue / unqueue row"],
  ["v", "visual range - space queues"],
  ["a · s", "queue all removable · safe only"],
  ["u / U", "clear entire queue / visible only"],
  ["x · d", "review removal of item or project"],
  ["c · ctrl+enter", "review queue (confirms)"],
  ["y · t · esc", "in a review: remove · trash · cancel"],
];

const HELP_VIEW: ReadonlyArray<HelpRow> = [
  [null, "view"],
  ["/", "filter list · tab cycles panes"],
  ["1 - 4", "risk filter"],
  ["f", "filter by risk · kind · size · age"],
  ["o", "sort size · name · age"],
  ["enter · i", "open item details"],
  ["ctrl-k / F2", "search actions and settings"],
  ["ctrl-o", "switch folder - fuzzy or a path"],
  ["b", "projects view ↔ full view"],
  ["backspace", "up one folder in the tree"],
  ["y", "copy row path"],
  ["S", "save queue as a plan"],
];

// The calm default screen has fewer keys, and `i` means something else here
// than in the full view, so it gets its own card rather than a filtered copy.
const HELP_PROJECTS: ReadonlyArray<HelpRow> = [
  [null, "projects"],
  ["↑↓ / j k", "move · wheel moves the cursor"],
  ["enter · l", "open a project · enter on an item: details"],
  ["h · esc", "close it"],
  ["space", "queue / unqueue the project or item"],
  ["a", "queue all removable"],
  ["i", "queue safe items in projects idle 30+ days"],
  ["u", "clear the queue"],
  ["x · d", "review removal of project or item"],
  ["c", "review queue (confirms)"],
  ["y · t · esc", "in a review: remove · trash · cancel"],
  ["/", "search projects"],
  ["b", "full view: folders, ranges, patterns, copy"],
  ["t · q", "theme · quit"],
];

const HELP_PATTERNS: ReadonlyArray<HelpRow> = [
  [null, "patterns (p)"],
  ["space", "toggle pattern"],
  ["/", "filter the catalog"],
  ["a · d", "add · remove custom"],
  ["w / W", "save patterns (review existing config)"],
  ["r", "rescan with new set"],
];

const HELP_APP: ReadonlyArray<HelpRow> = [
  [null, "app"],
  ["tab", "switch panes"],
  ["t", "theme dark · light · auto"],
  ["m", "pause / resume activity animation"],
  ["E", "swap scan engine js · rust"],
  ["q · ctrl-c", "quit · stop active cleanup"],
];

// Two columns split as move+queue+app | view+patterns so both land near the
// same height; a narrow terminal folds into a single column in reading order.
const HELP_LEFT: ReadonlyArray<HelpRow> = [...HELP_MOVE, ...HELP_QUEUE, ...HELP_APP];
const HELP_RIGHT: ReadonlyArray<HelpRow> = [...HELP_VIEW, ...HELP_PATTERNS];
const HELP_SINGLE: ReadonlyArray<HelpRow> = [
  ...HELP_MOVE,
  ...HELP_QUEUE,
  ...HELP_VIEW,
  ...HELP_PATTERNS,
  ...HELP_APP,
];

const HELP_FILTER_SYNTAX = "kind:x  risk:y  path:z  >100MiB  older:30d  is:dir  is:file  !term";

function keycapSeries(keys: string, tokens: ThemeTokens) {
  const parts = keys.split(/\s+[/·]\s+/).filter(Boolean);
  return (
    <box flexDirection="row" flexShrink={0} minWidth={0}>
      {parts.map((part, index) => (
        <text
          key={`${part}-${index}`}
          content={t`${index === 0 ? "" : " "}${keycap(part, tokens)}`}
          wrapMode="none"
        />
      ))}
    </box>
  );
}

function helpColumn(rows: ReadonlyArray<HelpRow>, keyWidth: number, tokens: ThemeTokens) {
  return (
    <box flexDirection="column" flexShrink={1} minWidth={0}>
      {rows.map(([keys, description], index) =>
        keys === null ? (
          <box key={`section-${description}`} flexDirection="column" flexShrink={0}>
            {index > 0 ? <text content="" /> : null}
            <text
              content={t`${bold(fg(tokens.accent)(description.toUpperCase()))}`}
              wrapMode="none"
            />
          </box>
        ) : (
          <box
            // Index, not the keycap: "space" and "/" legitimately appear in
            // two sections, and single-column mode concatenates both columns.
            key={`${keys}-${index}`}
            flexDirection="row"
            width="100%"
            flexShrink={0}
            minHeight={1}
          >
            <box width={keyWidth} flexShrink={0}>
              {keycapSeries(keys, tokens)}
            </box>
            <text
              content={description}
              fg={tokens.textSecondary}
              flexGrow={1}
              flexShrink={1}
              minWidth={0}
              wrapMode="word"
            />
          </box>
        ),
      )}
    </box>
  );
}

export function ProjectsHelp({ tokens, width }: { tokens: ThemeTokens; width: number }) {
  const keyWidth = width < 56 ? 15 : 18;
  const modalWidth = Math.min(72, Math.max(28, width - 4));
  return (
    <Modal tokens={tokens} title="Keyboard shortcuts" width={modalWidth}>
      {helpColumn(HELP_PROJECTS, keyWidth, tokens)}
      <text content="" />
      <text
        content={t`${fg(tokens.textDim)("esc unwinds one layer · ctrl-c quits")}`}
        wrapMode="word"
      />
    </Modal>
  );
}

export function HelpOverlay({ tokens, width }: { tokens: ThemeTokens; width: number }) {
  // Keys get keycaps, descriptions recede, section headers are the only accent.
  // At 100 columns and above the card uses two flexible columns; below that it
  // becomes one wrapping column inside the modal's own scrollbox.
  const keyWidth = width < 56 ? 15 : 18;
  const twoCol = width >= 100;
  const modalWidth = twoCol ? Math.min(96, width - 4) : Math.min(72, Math.max(28, width - 4));

  return (
    <Modal tokens={tokens} title="Keyboard shortcuts" width={modalWidth}>
      {twoCol ? (
        <box flexDirection="row" gap={3} width="100%">
          <box flexGrow={1} flexShrink={1} minWidth={0}>
            {helpColumn(HELP_LEFT, keyWidth, tokens)}
          </box>
          <box flexGrow={1} flexShrink={1} minWidth={0}>
            {helpColumn(HELP_RIGHT, keyWidth, tokens)}
          </box>
        </box>
      ) : (
        helpColumn(HELP_SINGLE, keyWidth, tokens)
      )}
      <text content="" />
      <text
        content={t`${fg(tokens.textDim)("filter")}  ${fg(tokens.textSecondary)(HELP_FILTER_SYNTAX)}`}
        wrapMode="word"
      />
      <text
        content={t`${fg(tokens.textDim)("esc unwinds one layer · ctrl-c stops cleanup, quits when idle")}`}
        wrapMode="word"
      />
    </Modal>
  );
}
