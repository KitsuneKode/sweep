/**
 * Direction C+ web tokens. These mirror the terminal tokens in
 * packages/ui/src/theme.ts on origin/feat/tui-cplus-2-theme-tokens, with the
 * web-only page/canvas split documented in prototypes/design-notes-cplus.md.
 */
export interface WebThemeTokens {
  bg: string;
  canvas: string;
  card: string;
  cardRaised: string;
  inset: string;
  border: string;
  borderStrong: string;
  canvasDot: string;
  text: string;
  textSoft: string;
  textMuted: string;
  textFaint: string;
  accent: string;
  accentInk: string;
  focusRing: string;
  safe: string;
  caution: string;
  danger: string;
  blocked: string;
  info: string;
  selection: string;
  selectionInk: string;
  hover: string;
  control: string;
  meterTrack: string;
  costCache: string;
  costInstall: string;
  costBuild: string;
  costCustom: string;
  diskDeveloper: string;
  diskApps: string;
  diskPhotos: string;
  diskVideos: string;
  diskMusic: string;
  diskDocs: string;
  diskDownloads: string;
  diskSystem: string;
  diskCaches: string;
  diskTrash: string;
  diskOther: string;
}

export const darkWebTokens: WebThemeTokens = {
  bg: "#0a0b0c",
  canvas: "#111113",
  card: "#1b1c1f",
  cardRaised: "#26282e",
  inset: "#16171a",
  border: "#2e3036",
  borderStrong: "#ffffff24",
  canvasDot: "#ffffff17",
  text: "#f7f7f8",
  textSoft: "#d2d3d8",
  textMuted: "#abacb5",
  textFaint: "#9496a0",
  accent: "#60a5fa",
  accentInk: "#0a0b0c",
  focusRing: "#60a5fa",
  safe: "#6ad58b",
  caution: "#eec154",
  danger: "#fc6e6a",
  blocked: "#9aa0ac",
  info: "#4ecee5",
  selection: "#243652",
  selectionInk: "#f7f7f8",
  hover: "#23252a",
  control: "#26282e",
  meterTrack: "#2a2c32",
  costCache: "#55d7be",
  costInstall: "#ad9efd",
  costBuild: "#fb984a",
  costCustom: "#ea85d3",
  diskDeveloper: "#ad9efd",
  diskApps: "#5fc9f4",
  diskPhotos: "#fa7fb3",
  diskVideos: "#cf8bea",
  diskMusic: "#90d378",
  diskDocs: "#56d3da",
  diskDownloads: "#c6d163",
  diskSystem: "#a6a19a",
  diskCaches: "#55d7be",
  diskTrash: "#fe895a",
  diskOther: "#dbae7b",
};

export const lightWebTokens: WebThemeTokens = {
  bg: "#fafafa",
  canvas: "#eff0f3",
  card: "#ffffff",
  cardRaised: "#eceef2",
  inset: "#f2f3f5",
  border: "#dfe1e6",
  borderStrong: "#11121424",
  canvasDot: "#1112141c",
  text: "#111214",
  textSoft: "#32343a",
  textMuted: "#4b4e57",
  textFaint: "#575a65",
  accent: "#1d4ed8",
  accentInk: "#ffffff",
  focusRing: "#1d4ed8",
  safe: "#036a34",
  caution: "#775801",
  danger: "#a92229",
  blocked: "#525763",
  info: "#046372",
  selection: "#d6e4fd",
  selectionInk: "#111214",
  hover: "#f1f2f5",
  control: "#e8eaef",
  meterTrack: "#e2e4ea",
  costCache: "#026758",
  costInstall: "#5a43a4",
  costBuild: "#904701",
  costCustom: "#8a3379",
  diskDeveloper: "#5a43a4",
  diskApps: "#00617f",
  diskPhotos: "#9c2c62",
  diskVideos: "#7a3992",
  diskMusic: "#346620",
  diskDocs: "#056569",
  diskDownloads: "#5b6100",
  diskSystem: "#5a554e",
  diskCaches: "#026758",
  diskTrash: "#983803",
  diskOther: "#7a5526",
};

export const semanticTokenNames = [
  "text",
  "textSoft",
  "textMuted",
  "textFaint",
  "accent",
  "safe",
  "caution",
  "danger",
  "blocked",
  "info",
  "costCache",
  "costInstall",
  "costBuild",
  "costCustom",
  "diskDeveloper",
  "diskApps",
  "diskPhotos",
  "diskVideos",
  "diskMusic",
  "diskDocs",
  "diskDownloads",
  "diskSystem",
  "diskCaches",
  "diskTrash",
  "diskOther",
] as const;

export const surfaceTokenNames = ["bg", "canvas", "card", "cardRaised", "control"] as const;
