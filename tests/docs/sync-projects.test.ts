// The README's list of the owner's other projects is generated, so the rules that pick and print it are tested.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
// @ts-expect-error the script is plain JavaScript
import { END, START, renderProjects, replaceBlock, selectProjects } from "../../scripts/sync-projects.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const repo = (name: string, over: Record<string, unknown> = {}) => ({ name, html_url: `https://github.com/o/${name}`, description: `${name} does a thing`, language: "Go", fork: false, archived: false, private: false, disabled: false, ...over });
const pick = (repos: unknown[]) => (selectProjects(repos, { owner: "o", self: "main-repo" }) as { name: string }[]).map((r) => r.name);

describe("selectProjects", () => {
  it("keeps original, active, described repositories, sorted by name", () => {
    assert.deepEqual(pick([repo("zeta"), repo("alpha")]), ["alpha", "zeta"]);
  });

  it("leaves out forks, archived, private, this repository, the profile repository, packaging and undescribed ones", () => {
    const repos = [repo("a-fork", { fork: true }), repo("old", { archived: true }), repo("secret", { private: true }), repo("main-repo"), repo("O"), repo("homebrew-tap"), repo("scoop-bucket"), repo("blank", { description: "" }), repo("nulled", { description: null }), repo("kept")];
    assert.deepEqual(pick(repos), ["kept"]);
  });
});

describe("renderProjects", () => {
  it("makes one linked row per project", () => {
    const table = renderProjects([repo("tool")]);
    assert.match(table, /\| \[tool\]\(https:\/\/github\.com\/o\/tool\) \| tool does a thing \| Go \|/);
  });

  it("cannot be broken by a description: pipes, markup and newlines are flattened, long text is cut", () => {
    const row = renderProjects([repo("x", { description: `a | b\n<script>c</script> ${"w ".repeat(400)}` })]).split("\n")[2];
    assert.equal(row.split("|").length, 5);
    assert.doesNotMatch(row, /[<>]/);
    assert.ok(row.length < 500);
  });

  it("says so when there is nothing to list", () => {
    assert.equal(renderProjects([]), "_None listed yet._");
  });
});

describe("replaceBlock", () => {
  const page = `before\n${START}\n\nold\n\n${END}\nafter\n`;
  it("swaps only what is between the markers, and twice gives the same page", () => {
    const once = replaceBlock(page, "NEW");
    assert.equal(once, `before\n${START}\n\nNEW\n\n${END}\nafter\n`);
    assert.equal(replaceBlock(once, "NEW"), once);
  });

  it("refuses a page without the markers rather than writing nothing silently", () => {
    assert.throws(() => replaceBlock("no markers", "NEW"), /no projects markers/);
  });
});

describe("README", () => {
  it("carries the markers the sync script writes between", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    assert.ok(readme.indexOf(START) > -1 && readme.indexOf(END) > readme.indexOf(START));
  });
});
