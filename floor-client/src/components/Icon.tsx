// The floor's icon set: one stroke weight on a 16px grid, drawn in the
// current text colour, so an icon never carries meaning a word does not.

import type { JSX } from "preact";

const PATHS = {
  floor: <><rect x="2" y="2.5" width="3.5" height="11" rx="1" /><rect x="6.25" y="2.5" width="3.5" height="7" rx="1" /><rect x="10.5" y="2.5" width="3.5" height="9" rx="1" /></>,
  git: <><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="6" r="1.5" /><path d="M4.5 5v6M11.5 7.5c0 2.5-2 3-5.5 3.6" /></>,
  agents: <><rect x="3" y="4" width="10" height="9" rx="2" /><path d="M8 1.5V4M6 8.5h.01M10 8.5h.01M6 11h4" /></>,
  history: <><path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" /><path d="M2.5 2.5v2.2h2.2M8 5v3.2l2.2 1.4" /></>,
  team: <><circle cx="6" cy="5.5" r="2.2" /><path d="M2 13c.4-2.2 2-3.5 4-3.5s3.6 1.3 4 3.5" /><path d="M10.5 3.6a2.2 2.2 0 0 1 0 4M12 9.8c1.1.5 1.8 1.6 2 3.2" /></>,
  connections: <><path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2a3.5 3.5 0 0 1-7 0z" /><path d="M8 11v2.5" /></>,
  settings: <><circle cx="8" cy="8" r="2" /><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" /></>,
  people: <><circle cx="7" cy="5.5" r="2.4" /><path d="M2.5 13.5c.5-2.4 2.3-3.8 4.5-3.8 1 0 1.9.3 2.6.8M12 9.5v4M10 11.5h4" /></>,
  portfolio: <><rect x="2" y="4.5" width="12" height="9" rx="1.5" /><path d="M5.5 4.5V3a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.5M2 8.5h12" /></>,
  external: <><path d="M6.5 3H3.5A1 1 0 0 0 2.5 4v8.5a1 1 0 0 0 1 1H12a1 1 0 0 0 1-1V9.5" /><path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5" /></>,
  arrow: <path d="M3 8h10M9 4l4 4-4 4" />,
  shield: <><path d="M8 1.8 13 3.6v4c0 3.2-2.1 5.4-5 6.6-2.9-1.2-5-3.4-5-6.6v-4z" /><path d="m5.8 8 1.6 1.6L10.4 6.6" /></>,
  workflow: <><path d="M4 2.5h5.5L12 5v8.5H4z" /><path d="M9.5 2.5V5H12M6 8h4M6 10.5h4" /></>,
  tracker: <><rect x="2.5" y="2.5" width="11" height="11" rx="2" /><path d="m5 8 2 2 4-4" /></>,
  // Three stations, the last one proven: install, build, test.
  environment: <><rect x="2" y="2.5" width="12" height="3" rx="1" /><rect x="2" y="6.5" width="12" height="3" rx="1" /><path d="M2.5 13.5h4M9.5 12.8l1.4 1.4 2.6-2.6" /></>,
  // Three nodes joined: a graph.
  graph: <><circle cx="4" cy="4" r="1.8" /><circle cx="12" cy="4" r="1.8" /><circle cx="8" cy="12" r="1.8" /><path d="M5.8 4h4.4M5 5.5l2.1 4.9M11 5.5l-2.1 4.9" /></>,
  // A speech bubble: asking the project's agent (ADR-111).
  ask: <path d="M2.5 3.5h11v7.5H8l-3.5 2.5V11h-2z" />,
  signout: <><path d="M6.5 13.5H3.5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3" /><path d="M10.5 11 13.5 8l-3-3M13.5 8H6" /></>,
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, class: cls }: { name: IconName; size?: number; class?: string }): JSX.Element {
  return (
    <svg class={`icon${cls ? ` ${cls}` : ""}`} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
