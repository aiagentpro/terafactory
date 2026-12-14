// Runs axe-core (WCAG 2.2 A and AA) over a served page in a DOM, for the open floor's and the hosted landing page's tests.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const AXE = readFileSync(join(import.meta.dirname, "..", "..", "node_modules", "axe-core", "axe.min.js"), "utf8");

/** The violations in `page` as `rule: target` lines. */
export async function axeViolations(page: string): Promise<string[]> {
  const dom = new JSDOM(page, { runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.eval(AXE);
  const axe = (dom.window as unknown as { axe: { run: (ctx: Document, opts: unknown) => Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }> } }).axe;
  // Contrast needs layout a DOM does not have; theme.test.tsx proves every token pair instead.
  const result = await axe.run(dom.window.document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, rules: { "color-contrast": { enabled: false } } });
  dom.window.close();
  // Built in this realm: arrays from the DOM's realm fail strict equality even when empty.
  return Array.from(result.violations).flatMap((v) => Array.from(v.nodes).map((n) => `${v.id}: ${Array.from(n.target).join(" ")}`));
}
