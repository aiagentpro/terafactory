// what the README and the onboarding pages tell a person to do names
// commands that exist and pages that exist, so they cannot go stale unseen.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const PAGES = ["README.md", "docs/quickstart.md", "docs/connect-a-tracker.md", "docs/credentials.md", "docs/troubleshooting.md", "docs/concepts.md", "docs/cli-reference.md"];
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");

/** The commands the CLI dispatches, from its dispatcher. */
function commands(): Set<string> {
  const main = read("cli/src/cli/main.ts");
  return new Set([...main.matchAll(/args\[0\] === "([a-z-]+)"/g)].map((m) => m[1]!));
}

describe("the onboarding pages", () => {
  it("link only to files that exist", () => {
    for (const page of PAGES) {
      for (const m of read(page).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        const target = m[1]!;
        if (/^[a-z]+:/.test(target)) continue;
        assert.ok(existsSync(resolve(ROOT, dirname(page), target)), `${page} links to ${target}, which does not exist`);
      }
    }
  });

  it("name only commands the CLI has, in code", () => {
    const known = commands();
    for (const page of PAGES) {
      const text = read(page);
      const fenced = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].flatMap((m) => m[1]!.split("\n")).map((l) => l.replace(/^\s*\$ /, "").trim());
      const prose = text.replace(/```[\s\S]*?```/g, "");
      const spans = [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!).concat(fenced);
      for (const s of spans) {
        const m = /^(?:npx @terafactory\/terafactory|terafactory) ([a-z][a-z-]*)\b/.exec(s.trim());
        if (!m) continue;
        const word = m[1]!;
        if (word.startsWith("-")) continue;
        assert.ok(known.has(word), `${page} tells the reader to run \`${s}\`, but terafactory has no command ${word}`);
      }
    }
  });

  it("ship in the package", () => {
    const files = JSON.parse(read("package.json")).files as string[];
    for (const p of PAGES.filter((p) => p.startsWith("docs/"))) assert.ok(files.includes(p), `${p} is not in the package's files`);
  });
});
