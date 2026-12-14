// Smoke test for the scaffold itself. Confirms the test runner is wired
// up and Node's type-stripping is functional on the current Node version.
//
// phase 0 of the archived `docs/archive/build-plan.md`. Replaced by real workflow tests as the
// tracer bullet (day 4) lands.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

describe("scaffold", () => {
  it("test runner is wired", () => {
    assert.equal(1 + 1, 2);
  });

  it("strict types compile", () => {
    const value: number = 42;
    assert.equal(typeof value, "number");
  });
});
