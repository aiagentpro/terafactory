// The floor wears the Terafactory brand: its palette, square hairline geometry and self-hosted type.
// NFR-ACCESS-01; brand identity system TF/01 (look and feel only).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DARK } from "../../floor-client/src/tokens.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const css = readFileSync(join(ROOT, "floor-client", "src", "styles.css"), "utf8");

describe("brand palette", () => {
  it("draws the dark theme from the brand's ink and paper scale, with cyan as the one accent", () => {
    assert.deepEqual([DARK.page, DARK.rail, DARK.card, DARK["line-strong"], DARK["text-3"], DARK.text, DARK.accent], ["#000000", "#07070A", "#15171B", "#3A3E44", "#9AA0A6", "#F6F7F8", "#7DD3E0"]);
  });

  it("keeps the four status lights for state only", () => {
    assert.deepEqual([DARK.pass, DARK.wait, DARK.stop, DARK.run], ["#5BC079", "#E8B958", "#E45A4D", "#5DA5E0"]);
  });
});

describe("brand geometry", () => {
  it("has no rounded corners, gradients, blurred shadows or backdrop filters", () => {
    assert.equal(/border-radius\s*:\s*[1-9]/.test(css), false, "a rounded corner");
    assert.equal(/gradient\(/.test(css), false, "a gradient");
    assert.equal(/backdrop-filter/.test(css), false, "a backdrop filter");
    const shadows = [...css.matchAll(/box-shadow:\s*([^;]+);/g)].map((m) => m[1]!).filter((v) => !/^(inset\s+[^,]*)(,\s*inset\s+[^,]*)*$/.test(v.replace(/\([^)]*\)/g, "x")));
    assert.deepEqual(shadows, [], "an elevation shadow");
  });

  it("sets numerals and identifiers in JetBrains Mono and the interface in Geist", () => {
    assert.match(css, /font-family: "Geist"/);
    assert.match(css, /"JetBrains Mono"/);
    assert.equal(/Geist Mono/.test(css), false);
  });
});

describe("brand assets", () => {
  it("ships the logo, the tf mark and the favicon files the floor links", () => {
    for (const f of ["terafactory-primary.svg", "terafactory-inverse.svg", "terafactory-on-accent.svg", "terafactory-lockup.svg", "terafactory-mark.svg", "favicon.svg", "favicon-16.png", "favicon-32.png", "favicon-64.png", "social-preview.png"]) {
      assert.ok(existsSync(join(ROOT, "docs", "brand", f)), f);
    }
  });

  it("states that the brand assets are not under the Apache-2.0 licence", () => {
    assert.match(readFileSync(join(ROOT, "docs", "brand", "README.md"), "utf8"), /not licensed under the Apache License/i);
  });
});
