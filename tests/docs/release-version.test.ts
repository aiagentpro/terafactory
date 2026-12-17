// A page that names a release names the one in package.json, so a version bump cannot leave a stale claim behind.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const RELEASE = /\b\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+\b/g;
const version = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

// CHANGELOG.md is history: it names past releases on purpose.
const pages = (): string[] => ["README.md", ...["docs", "docs/i18n"].flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => f.endsWith(".md")).map((f) => `${d}/${f}`))];

describe("release versions named in the README and docs", () => {
  it("are the one in package.json", () => {
    const stale = pages().flatMap((page) => [...readFileSync(join(ROOT, page), "utf8").matchAll(RELEASE)].filter((m) => m[0] !== version).map((m) => `${page} names ${m[0]}, package.json is ${version}`));
    assert.deepEqual(stale, []);
  });

  it("shows the published release by badge, not by a typed number", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    assert.match(readme, /img\.shields\.io\/npm\/v\/terafactory/);
    assert.doesNotMatch(readme, /img\.shields\.io\/badge\/version-/);
  });
});
