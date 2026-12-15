// The open edition carries no trace of the closed legacy-modernisation product: a deny list over every tracked text file.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

/** Whole-word terms, plus the compound ones a word boundary would miss. */
const DENIED: readonly RegExp[] = [
  /\b(cics|mainframe|cobol|jcl|abap|zosmf|teragraph|strangler|carddemo)\b/i,
  /(^|[^a-z])estate/i,
  /[a-z]Estate/,
  /legacy platform/i,
];

/** Files allowed to name a denied term, each with why. */
const ALLOWED: ReadonlyMap<string, string> = new Map([
  ["tests/oss/forbidden-terms.test.ts", "this guard names the terms it denies"],
  ["package-lock.json", "integrity hashes are arbitrary text, not prose"],
]);

const BINARY = /\.(webp|png|jpe?g|gif|ico|woff2?|ttf|pdf|docx|zip|gz|tgz)$/i;

function tracked(): readonly string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter((f) => f !== "" && !BINARY.test(f) && !ALLOWED.has(f));
}

describe("the open edition's tracked files", () => {
  it("name nothing of the closed legacy-modernisation product", () => {
    const hits: string[] = [];
    for (const file of tracked()) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, file), "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      text.split("\n").forEach((line, i) => {
        const rule = DENIED.find((re) => re.test(line));
        if (rule) hits.push(`${file}:${i + 1} matches ${rule}`);
      });
    }
    assert.deepEqual(hits, []);
  });

  it("keeps every allowlist entry pointing at a tracked file, each with a reason", () => {
    const all = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0"));
    for (const [file, why] of ALLOWED) {
      assert.ok(all.has(file), `${file} is allowed but not tracked`);
      assert.ok(why.length > 0);
    }
  });
});
