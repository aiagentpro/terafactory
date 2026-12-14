import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { whatFailed } from "../../cli/src/loop/verify.ts";

describe("a retry is told what its failing check's record says failed (KT-500)", () => {
  it("names failed steps, failed tests and printed errors, not setup steps or passes", () => {
    const text = whatFailed({
      steps: [{ name: "Install", outcome: "FAIL", exit_code: 1, setup: true }, { name: "Lint", outcome: "FAIL", exit_code: 1 }, { name: "Unit tests", outcome: "PASS", exit_code: 0 }],
      tests: { format: "junit-xml", status: "parsed", results: [{ name: "test_ok", outcome: "PASS" }, { name: "test_slug", suite: "pytest", outcome: "FAIL" }] },
      diagnostics: [{ step: "Lint", file: "tests/test_a.py", code: "F401", message: "`pytest` imported but unused" }, { step: null, file: "app.py", code: null, message: "bad" }],
    });
    assert.equal(text, [
      "Steps that failed:", "- Lint",
      "Tests that failed:", "- pytest > test_slug",
      "Errors it printed:", "- Lint: tests/test_a.py: F401 `pytest` imported but unused", "- app.py: bad",
    ].join("\n"));
  });

  it("says nothing for a record with no named failure, and bounds a long list", () => {
    assert.equal(whatFailed({ exit_code: 1 }), "");
    assert.equal(whatFailed(undefined), "");
    const many = whatFailed({ diagnostics: Array.from({ length: 25 }, (_, i) => ({ step: null, file: `f${i}.py`, code: "E1", message: "x" })) });
    assert.equal(many.split("\n").length, 1 + 20 + 1);
    assert.match(many, /- and 5 more in the full output$/);
  });
});
