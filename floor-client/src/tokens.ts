// Design tokens for the floor. The only place
// colours are defined: the build turns these into CSS custom properties
// and the tests check their contrast, so the two can never drift.

export type Theme = "dark" | "light";
/** The viewer's choice: a theme, or the system's setting. */
export type ThemeChoice = Theme | "system";

/**
 * Semantic colour roles; every rule in styles.css uses these names. The dark set is the Terafactory
 * brand scale (Ink 0/1/3, Paper 5/3/1, cyan, four status lights); roles the brand names no step for
 * (chip, line, text-2, the status tints) are derived from it, never a new hue.
 * Status colours mean state only; cyan is the accent and marks the active place.
 */
export const DARK = {
  page: "#000000",
  rail: "#07070A",
  panel: "#07070A",
  card: "#15171B",
  chip: "#1D2025",
  line: "#2A2D33",
  "line-strong": "#3A3E44",
  dot: "#15171B",
  text: "#F6F7F8",
  "text-2": "#BDC2C8",
  "text-3": "#9AA0A6",
  pass: "#5BC079",
  "pass-text": "#5BC079",
  "pass-bg": "#0C1A11",
  "pass-line": "#2C6A41",
  stop: "#E45A4D",
  "stop-text": "#EE7B6F",
  "stop-bg": "#1C0F0E",
  "stop-line": "#7C3029",
  wait: "#E8B958",
  "wait-text": "#E8B958",
  "wait-bg": "#1C1608",
  "wait-line": "#6A5420",
  run: "#5DA5E0",
  "run-text": "#7DB8E8",
  accent: "#7DD3E0",
  link: "#7DD3E0",
  "live-bg": "#07070A",
  "live-text": "#BDC2C8",
  "live-line": "#3A3E44",
  // A passing word on the live (terminal-dark) surface, in either theme.
  "live-pass": "#5BC079",
  // Ink on the live surface, in either theme: a heading on the dark band reads as the page's own.
  "live-ink": "#F6F7F8",
  "sel-bg": "#15171B",
  "on-accent": "#000000",
  // The keyboard focus ring: 3:1 or better against every background it is drawn on.
  focus: "#7DD3E0",
} as const;

export type TokenName = keyof typeof DARK;

/** The light set: the brand's inverse, Paper 1 ground with black ink; the live activity line stays dark, like a terminal. */
export const LIGHT: Readonly<Record<TokenName, string>> = {
  page: "#F6F7F8",
  rail: "#ECEEF0",
  panel: "#FFFFFF",
  card: "#FFFFFF",
  chip: "#E6E8EB",
  line: "#D5D8DC",
  "line-strong": "#B4B9BF",
  dot: "#E6E8EB",
  text: "#000000",
  "text-2": "#3A3E44",
  "text-3": "#555A61",
  pass: "#1F8A44",
  "pass-text": "#176B35",
  "pass-bg": "#E3F4E8",
  "pass-line": "#7BC493",
  stop: "#DE4D3F",
  "stop-text": "#A82A1F",
  "stop-bg": "#FBE9E6",
  "stop-line": "#E3A199",
  wait: "#B8860B",
  "wait-text": "#6F4F00",
  "wait-bg": "#FAF0D2",
  "wait-line": "#DDBF6A",
  run: "#2A74B8",
  "run-text": "#1B5C99",
  accent: "#0A6B7A",
  link: "#0A6B7A",
  "live-bg": "#07070A",
  "live-text": "#BDC2C8",
  "live-line": "#3A3E44",
  "live-pass": "#5BC079",
  "live-ink": "#F6F7F8",
  "sel-bg": "#E6E8EB",
  "on-accent": "#000000",
  // The brand cyan is 1.5:1 on Paper 1; a deep cyan keeps the ring visible.
  focus: "#0A6B7A",
};

export const TOKENS: Readonly<Record<Theme, Readonly<Record<TokenName, string>>>> = { dark: DARK, light: LIGHT };

/** Agent badge tints: neutral steps of the brand's paper scale, never a hue (colour is for state), always shown with the agent's name. */
export const AGENT_COLOURS: Readonly<Record<string, string>> = {
  codex: "#F6F7F8",
  "claude-code": "#DDE0E4",
  opencode: "#C6CACF",
  "kimi-code": "#B1B6BC",
  cline: "#A3A8AE",
  dsh: "#9AA0A6",
};
/** For an agent not listed above; same band, chosen by name so it never changes between renders. */
const EXTRA_AGENT_COLOURS = ["#EAECEF", "#BCC1C6", "#A8ADB3"];

export function agentColour(agent: string): string {
  const known = AGENT_COLOURS[agent];
  if (known) return known;
  let h = 0;
  for (const c of agent) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return EXTRA_AGENT_COLOURS[h % EXTRA_AGENT_COLOURS.length]!;
}

const vars = (set: Readonly<Record<string, string>>): string => Object.entries(set).map(([k, v]) => `--${k}:${v}`).join(";");

/**
 * The token block the build prepends to styles.css. With no choice stored,
 * the system setting picks the theme in CSS alone, so the page never
 * flashes the wrong one; a choice sets data-theme, which wins.
 */
export function tokenCss(): string {
  return [
    `:root{${vars(DARK)}}`,
    `@media (prefers-color-scheme: light){:root:not([data-theme]){${vars(LIGHT)}}}`,
    `[data-theme="dark"]{${vars(DARK)}}`,
    `[data-theme="light"]{${vars(LIGHT)}}`,
    // Agent identity colours, the same in every theme, for pages that cannot set them inline (the landing page).
    `:root{${vars(Object.fromEntries(Object.entries(AGENT_COLOURS).map(([k, v]) => [`agent-${k}`, v])))}}`,
    "",
  ].join("\n");
}
