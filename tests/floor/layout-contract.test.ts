// the style rules that keep floor content inside its container at
// 1280–1920px. jsdom does no layout, so this pins the rules themselves; the
// three-width browser measurement that found each overflow is in the story.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const CLIENT = resolve(import.meta.dirname, "../../floor-client/src");
const CSS = readFileSync(join(CLIENT, "styles.css"), "utf8");

/** The declarations of the first rule whose selector list is exactly `selector`, outside media queries. */
function rule(selector: string): string {
  const m = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(CSS);
  assert.ok(m, `no rule for ${selector}`);
  return m[2]!;
}

describe("floor layout holds at desktop widths (KT-168)", () => {
  it("a card's key never wraps mid-identifier and its seal wraps to its own line", () => {
    assert.match(rule(".card__key"), /white-space:\s*nowrap/);
    assert.match(rule(".card__top"), /flex-wrap:\s*wrap/);
    assert.match(rule(".seal"), /white-space:\s*nowrap/);
    assert.match(rule(".column__waiting"), /white-space:\s*nowrap/);
  });

  it("the signed record wraps long paths and commands, and puts each evidence id under its check", () => {
    assert.match(rule(".record__stored"), /overflow-wrap:\s*anywhere/);
    assert.match(rule(".record__verify"), /overflow-wrap:\s*anywhere/);
    assert.match(rule(".record__checks li"), /grid-template-columns:\s*26px minmax\(0, 1fr\);/);
    assert.match(rule(".record__checks li > .mono"), /grid-column:\s*2/);
  });

  it("the Git diff column keeps at least 480px", () => {
    assert.match(rule(".gitv__cols"), /minmax\(480px,/);
    assert.match(CSS, /@media \(min-width: 1680px\) \{\s*\.gitv__cols \{[^}]*minmax\(520px,/);
  });

  it("no table is visually hidden directly, since a table cannot shrink to 1px and widens the page", () => {
    const offenders = readdirSync(join(CLIENT, "components")).filter((f) => /<table[^>]*class="[^"]*visually-hidden/.test(readFileSync(join(CLIENT, "components", f), "utf8")));
    assert.deepEqual(offenders, []);
  });
});

/** The declarations for `selector` inside the media query that opens with `query`. */
function ruleIn(query: string, selector: string): string {
  const blocks = [...CSS.matchAll(new RegExp(`@media \\(${query.replace(/[()]/g, "\\$&")}\\)\\s*\\{([\\s\\S]*?)\\n\\}`, "g"))].map((m) => m[1]!);
  for (const b of blocks) {
    const m = new RegExp(`(^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(b);
    if (m) return m[2]!;
  }
  assert.fail(`no ${selector} rule inside @media (${query})`);
}

describe("floor on phones and small laptops (KT-171)", () => {
  it("below 768px shows the andon lane first, as one list, never hidden", () => {
    assert.match(ruleIn("max-width: 767px", ".andon"), /order:\s*-1/);
    assert.match(ruleIn("max-width: 767px", ".board--andon"), /display:\s*flex/);
    assert.doesNotMatch(ruleIn("max-width: 767px", ".board--andon"), /display:\s*none/);
    assert.match(ruleIn("max-width: 767px", ".board"), /grid-template-columns:\s*1fr\s*!important/);
  });

  it("below 768px a menu reaches every view and Sign out; from 768px the rail does", () => {
    assert.match(rule(".phone-menu"), /display:\s*none/);
    assert.match(ruleIn("max-width: 767px", ".phone-menu"), /display:\s*block/);
  });

  it("the 768–1279px rail keeps Sign out", () => {
    assert.match(ruleIn("max-width: 1279px", ".rail__who > span"), /display:\s*none/);
    assert.doesNotMatch(CSS, /\.rail__who\s*\{\s*display:\s*none/);
  });
});
