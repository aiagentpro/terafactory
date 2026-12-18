// The npm tag a release goes out under: before 1.0 every version is an alpha and must be `latest`, so a plain
// `npm install terafactory` gets the newest; from 1.0 a prerelease keeps its own tag and never moves `latest`.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(resolve(import.meta.dirname, "..", "..", ".github", "workflows", "release.yml"), "utf8");
const rule = workflow.split("\n").filter((l) => /^\s*(tag=latest|case "\$version")/.test(l)).map((l) => l.trim()).join("\n");

function tagFor(version: string): string {
  const r = spawnSync("bash", ["-c", `version=${version}\n${rule}\necho "$tag"`], { encoding: "utf8" });
  return r.stdout.trim();
}

describe("the npm tag of a release", () => {
  it("is latest for every 0.x version, so the newest alpha is what plain install gets", () => {
    assert.match(rule, /case/, "the rule was found in release.yml");
    assert.equal(tagFor("0.1.0-alpha.7"), "latest");
    assert.equal(tagFor("0.2.0"), "latest");
  });

  it("is latest for a stable release and the prerelease's own label from 1.0", () => {
    assert.equal(tagFor("1.0.0"), "latest");
    assert.equal(tagFor("1.1.0-rc.1"), "rc");
    assert.equal(tagFor("2.0.0-beta.3"), "beta");
  });
});
