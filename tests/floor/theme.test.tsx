// W6-FLOOR-011 light and dark themes. docs/design.md §13.7
// Tokens; NFR-ACCESS-01.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { TOKENS, DARK, LIGHT, AGENT_COLOURS, agentColour, tokenCss, type TokenName } from "../../floor-client/src/tokens.ts";
import { THEME_KEY, applyThemeChoice, chooseTheme, effectiveTheme, storedTheme } from "../../floor-client/src/theme.ts";
import { routeOf, titleFor } from "../../floor-client/src/router.ts";
import { ThemeSwitch } from "../../floor-client/src/components/ThemeSwitch.tsx";

/** WCAG 2.2 relative luminance and contrast ratio. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Every text colour the stylesheet draws on each background it draws it on. Body text needs 4.5:1. */
const TEXT_PAIRS: readonly [TokenName, TokenName][] = [
  ["text", "page"], ["text", "rail"], ["text", "panel"], ["text", "card"], ["text", "sel-bg"],
  ["text-2", "page"], ["text-2", "panel"], ["text-2", "card"], ["text-2", "chip"],
  ["text-3", "rail"], ["text-3", "panel"], ["text-3", "card"],
  ["pass-text", "card"], ["pass-text", "panel"], ["stop-text", "stop-bg"], ["stop-text", "panel"],
  ["wait-text", "wait-bg"], ["wait-text", "panel"], ["wait-text", "card"],
  ["link", "page"], ["link", "rail"], ["link", "card"],
  ["live-text", "live-bg"],
  ["on-accent", "pass"], ["on-accent", "stop"], ["on-accent", "wait"],
  ["page", "text"],
  // Views added with the floor-level, Git, History and persona screens.
  ["text-3", "page"], ["text-2", "rail"], ["text-2", "sel-bg"], ["wait-text", "page"], ["stop-text", "page"],
  ["pass-text", "pass-bg"], ["link", "panel"], ["link", "sel-bg"], ["text", "chip"], ["text", "stop-bg"], ["text", "wait-bg"],
  // Line counts and proof words on a selected commit or file (Git view).
  ["pass-text", "sel-bg"], ["stop-text", "sel-bg"], ["wait-text", "sel-bg"], ["text-2", "panel"],
];

describe("theme tokens (NFR-ACCESS-01)", () => {
  it("defines the same roles in both themes", () => {
    assert.deepEqual(Object.keys(LIGHT).sort(), Object.keys(DARK).sort());
  });

  for (const theme of ["dark", "light"] as const) {
    it(`meets WCAG AA 4.5:1 for every text pair in the ${theme} theme`, () => {
      const t = TOKENS[theme];
      const failing = TEXT_PAIRS.map(([fg, bg]) => [fg, bg, contrast(t[fg], t[bg])] as const).filter(([, , r]) => r < 4.5);
      assert.deepEqual(failing.map(([fg, bg, r]) => `${fg} on ${bg}: ${r.toFixed(2)}`), []);
    });

    it(`gives agent initials 4.5:1 on every agent colour in the ${theme} theme`, () => {
      const colours = [...Object.values(AGENT_COLOURS), agentColour("some-new-agent")];
      for (const c of colours) assert.ok(contrast(TOKENS[theme]["on-accent"], c) >= 4.5, `${c}: ${contrast(TOKENS[theme]["on-accent"], c).toFixed(2)}`);
    });
  }

  it("lets the system choose until the viewer does, in CSS alone", () => {
    const css = tokenCss();
    assert.match(css, /^:root\{--page:#101318/);
    assert.match(css, /@media \(prefers-color-scheme: light\)\{:root:not\(\[data-theme\]\)\{--page:#EEF0F3/);
    assert.match(css, /\[data-theme="dark"\]\{--page:#101318/);
    assert.match(css, /\[data-theme="light"\]\{--page:#EEF0F3/);
  });
});

describe("theme choice", () => {
  const memory = (): Storage => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 } as Storage;
  };

  it("follows the system until a choice is stored, then keeps the choice", () => {
    assert.equal(effectiveTheme(null, true), "light");
    assert.equal(effectiveTheme(null, false), "dark");
    const storage = memory();
    const attrs: Record<string, string> = {};
    assert.equal(chooseTheme("light", { setAttribute: (k, v) => void (attrs[k] = v) }, storage), true);
    assert.equal(attrs["data-theme"], "light");
    assert.equal(storedTheme(storage), "light");
    assert.equal(effectiveTheme(storedTheme(storage), false), "light", "the choice wins over the system");
  });

  it("ignores a stored value it does not recognise and survives storage that throws", () => {
    const storage = memory();
    storage.setItem(THEME_KEY, "sepia");
    assert.equal(storedTheme(storage), null);
    const locked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } } as unknown as Storage;
    assert.equal(storedTheme(locked), null);
    const attrs: Record<string, string> = {};
    assert.equal(chooseTheme("dark", { setAttribute: (k, v) => void (attrs[k] = v) }, locked), false, "applied but not kept");
    assert.equal(attrs["data-theme"], "dark");
  });

  it("renders the switch as a labelled group that marks the current theme", () => {
    const html = renderToString(<ThemeSwitch theme="light" onChoose={() => undefined} />);
    assert.match(html, /role="group" aria-label="Theme"/);
    assert.match(html, /aria-pressed="false"[^>]*>.*Dark/);
    assert.match(html, /aria-pressed="true"[^>]*>.*Light/);
  });
});

describe("focus and theme choice (KT-172)", () => {
  it("the focus ring contrasts 3:1 or better with every background it is drawn on, in both themes", () => {
    for (const [name, t] of Object.entries(TOKENS)) {
      for (const bg of ["page", "rail", "panel", "card", "chip", "sel-bg"] as const) {
        assert.ok(contrast(t.focus, t[bg]) >= 3, `${name}: focus on ${bg} is ${contrast(t.focus, t[bg]).toFixed(2)}:1`);
      }
    }
  });

  it("offers System beside Dark and Light, and System forgets the choice so the system setting decides", () => {
    assert.match(renderToString(<ThemeSwitch theme="system" onChoose={() => undefined} />), /aria-pressed="true"[^>]*>[\s\S]*?System/);
    const attrs = new Map<string, string>([["data-theme", "light"]]);
    const root = { setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k) };
    const store = new Map<string, string>([[THEME_KEY, "light"]]);
    const storage = { setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    assert.equal(applyThemeChoice("system", root, storage), true);
    assert.deepEqual([attrs.has("data-theme"), store.has(THEME_KEY)], [false, false]);
    applyThemeChoice("dark", root, storage);
    assert.deepEqual([attrs.get("data-theme"), store.get(THEME_KEY)], ["dark", "dark"]);
  });

  it("every page names itself", () => {
    assert.equal(titleFor(routeOf("/")), "Floor · terafactory floor");
    assert.equal(titleFor(routeOf("/floor/andon")), "Floor: Needs a person · terafactory floor");
    assert.equal(titleFor(routeOf("/units/KT-1")), "Unit KT-1 · terafactory floor");
    assert.equal(titleFor(routeOf("/views/reviewer")), "Review · terafactory floor");
    assert.equal(titleFor(routeOf("/nope")), "Not found · terafactory floor");
  });
});
