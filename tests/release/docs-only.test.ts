// CI skips the full suite only for a change to reader-facing documentation.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

const SCRIPT = join(resolve(import.meta.dirname, "../.."), "scripts", "docs-only.sh");
const docsOnly = (...paths: string[]): string => execFileSync("bash", [SCRIPT], { input: paths.map((p) => `${p}\n`).join(""), encoding: "utf8" }).trim();

describe("scripts/docs-only.sh", () => {
  it("accepts a change to documentation alone", () => {
    assert.equal(docsOnly("README.md", "CHANGELOG.md", "docs/i18n/README.ja.md", "docs/demo.gif"), "true");
  });

  it("refuses a change that carries anything else", () => {
    for (const path of ["cli/src/loop/verify.ts", "factory/guardrails.md", "factory/skills/acceptance-tests/SKILL.md", "examples/demo-spec/README.md", "AGENTS.md", "package.json", "docs/benchmarks/routing-lift.md", ".github/workflows/ci.yml", "scripts/docs-only.sh"]) {
      assert.equal(docsOnly("README.md", path), "false", path);
    }
  });

  it("refuses when no changed path is known", () => {
    assert.equal(docsOnly(), "false");
  });
});
