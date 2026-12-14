// Design tokens for the floor (docs/design.md §13.7). The only place
// colours are defined: the build turns these into CSS custom properties
// and the tests check their contrast, so the two can never drift.

export type Theme = "dark" | "light";
/** The viewer's choice: a theme, or the system's setting. */
export type ThemeChoice = Theme | "system";

/** Semantic colour roles; every rule in styles.css uses these names. */
export const DARK = {
  page: "#101318",
  rail: "#0C0F13",
  panel: "#13171D",
  card: "#1B2028",
  chip: "#232A34",
  line: "#222831",
  "line-strong": "#2C333E",
  dot: "#1A1F27",
  text: "#E9ECEF",
  "text-2": "#9AA4B2",
  "text-3": "#8F99A8",
  pass: "#43D69B",
  "pass-text": "#7FE0B4",
  "pass-bg": "#12291F",
  "pass-line": "#2F6B52",
  stop: "#FF5E52",
  "stop-text": "#FF8A80",
  "stop-bg": "#1E1314",
  "stop-line": "#7A2C27",
  wait: "#F2C230",
  "wait-text": "#F6D56B",
  "wait-bg": "#3A2F0E",
  "wait-line": "#5C4A12",
  link: "#9CC0FF",
  "live-bg": "#0E1116",
  "live-text": "#B9D0FF",
  "live-line": "#2C3A55",
  // A passing word on the live (terminal-dark) surface, in either theme.
  "live-pass": "#7FE0B4",
  // Ink on the live surface, in either theme: a heading on the dark band reads as the page's own.
  "live-ink": "#E9ECEF",
  "sel-bg": "#1B2230",
  "on-accent": "#0C0F13",
  // The keyboard focus ring: 3:1 or better against every background it is drawn on.
  focus: "#F2C230",
} as const;

export type TokenName = keyof typeof DARK;

/** The light set: same roles, cool greys rather than cream; the live activity line stays dark, like a terminal. */
export const LIGHT: Readonly<Record<TokenName, string>> = {
  page: "#EEF0F3",
  rail: "#E5E8EC",
  panel: "#F8F9FB",
  card: "#FDFDFE",
  chip: "#E7EBF0",
  line: "#DCE0E6",
  "line-strong": "#CDD3DB",
  dot: "#DDE1E6",
  text: "#151A21",
  "text-2": "#4F5967",
  "text-3": "#5B6573",
  pass: "#1F9D66",
  "pass-text": "#137A4D",
  "pass-bg": "#DDF3E8",
  "pass-line": "#7CC7A2",
  stop: "#E04A3E",
  "stop-text": "#B8261C",
  "stop-bg": "#FBEAE8",
  "stop-line": "#E3A39D",
  wait: "#F2C230",
  "wait-text": "#7A5A00",
  "wait-bg": "#F7E7B0",
  "wait-line": "#E3C766",
  link: "#2F5FB3",
  "live-bg": "#1C2330",
  "live-text": "#B9D0FF",
  "live-line": "#B8C8E6",
  "live-pass": "#7FE0B4",
  // Ink on the live surface, in either theme: a heading on the dark band reads as the page's own.
  "live-ink": "#E9ECEF",
  "sel-bg": "#E8EFFA",
  "on-accent": "#0C0F13",
  // Amber on a light page is 1.6:1; a deep blue keeps the ring visible.
  focus: "#1F4FB8",
};

export const TOKENS: Readonly<Record<Theme, Readonly<Record<TokenName, string>>>> = { dark: DARK, light: LIGHT };

/** Agent identity colours: the same in every theme, always shown with the agent's name. */
export const AGENT_COLOURS: Readonly<Record<string, string>> = {
  codex: "#8CB4FF",
  "claude-code": "#F2A36B",
  opencode: "#5ED1C1",
  "kimi-code": "#C3A0FF",
  cline: "#E6C07B",
  dsh: "#9AD17E",
};
/** For an agent not listed above; same lightness band, chosen by name so it never changes between renders. */
const EXTRA_AGENT_COLOURS = ["#F29BC4", "#7FD4F2", "#D4C27F"];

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
