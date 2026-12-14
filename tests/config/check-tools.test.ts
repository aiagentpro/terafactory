// AC3 — the programs a check's script runs, read from the script as
// written: what setup and doctor name when one is not installed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { toolsOf } from "../../cli/src/config/checks.ts";

describe("toolsOf (KT-200 AC3)", () => {
  it("names each program once, in order, past shell words, assignments, the project's own scripts and variables", () => {
    const script = "set -e\nexport CI=true GITHUB_OUTPUT=/dev/null\ncd backend\npoetry install --with dev\npoetry run pip install -r worker/requirements.txt\nmake lint && make test-unit | tee out.txt\nFOO=1 npm ci; echo done\n./scripts/check.sh\n$HOME/bin/x\n# comment\nif true; then cargo test; fi";
    assert.deepEqual(toolsOf(script), ["poetry", "make", "tee", "npm", "cargo"]);
  });

  it("names nothing it cannot read as a program", () => {
    assert.deepEqual(toolsOf(""), []);
    assert.deepEqual(toolsOf("  \n# only a comment\n"), []);
  });
});
