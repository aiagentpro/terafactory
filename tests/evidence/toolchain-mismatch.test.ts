// ADR-095: a check or test that failed because the machine's toolchain is not
// the version the project pins is read as the environment's, by the words
// each ecosystem prints for it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { toolchainMismatch } from "../../cli/src/evidence/toolchain-mismatch.ts";

describe("toolchainMismatch", () => {
  const said: [string, string][] = [
    ["go", "go: go.mod requires go >= 1.23.0 (running go 1.21.5; GOTOOLCHAIN=local)"],
    ["yarn", 'error my-app@1.0.0: The engine "node" is incompatible with this module. Expected version ">=20". Got "18.19.0"'],
    ["pnpm", " ERR_PNPM_UNSUPPORTED_ENGINE  Unsupported environment (bad pnpm and/or Node.js version)"],
    ["npm", "npm error code EBADENGINE"],
    ["pip", "ERROR: Package 'app' requires a different Python: 3.10.12 not in '>=3.11'"],
    ["poetry", "The currently activated Python version 3.10.12 is not supported by the project (^3.11)."],
    ["cargo", "error: package `tokio v1.40.0` cannot be built because it requires rustc 1.70 or newer, while the currently active rustc version is 1.65.0"],
    ["java", "[ERROR] Failed to execute goal ... Fatal error compiling: error: release version 21 not supported"],
    [".NET", "error NETSDK1045: The current .NET SDK does not support targeting .NET 8.0."],
  ];
  for (const [tool, line] of said) {
    it(`reads ${tool}'s words for a toolchain of the wrong version`, () => {
      assert.equal(toolchainMismatch(`some output before\n${line}\nand after`), line.trim());
    });
  }
  it("reads nothing into a test that failed on its own", () => {
    assert.equal(toolchainMismatch("FAIL src/add.test.ts\n  expected 3, got 4\nnpm warn EBADENGINE Unsupported engine"), null, "npm's warning alone is not a failure");
  });
});
