// W3-RUNNER-007. Unit tests for the pure PR-check-summary
// helpers (cli/src/loop/checks.ts) — the end-to-end "the loop actually
// retries on a failing check and merges on green" proof lives in
// run-until-merged.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { decisiveChecks, namesGate, summarizeChecks, formatFailingChecksFeedback, type PrCheck } from "../../cli/src/loop/checks.ts";

describe("summarizeChecks", () => {
  it("returns passed when every check passed", () => {
    const checks: PrCheck[] = [{ name: "build", state: "pass" }, { name: "lint", state: "skipping" }];
    assert.equal(summarizeChecks(checks), "passed");
  });

  it("returns passed for an empty check list (nothing required)", () => {
    assert.equal(summarizeChecks([]), "passed");
  });

  it("returns pending when any check is still running and none have failed", () => {
    const checks: PrCheck[] = [{ name: "build", state: "pass" }, { name: "test", state: "pending" }];
    assert.equal(summarizeChecks(checks), "pending");
  });

  it("waits for a required check that has not registered yet, instead of passing an empty list (KT-200)", () => {
    assert.equal(summarizeChecks([], ["python-checks"]), "pending", "right after a PR opens GitHub reports no checks");
    assert.equal(summarizeChecks([{ name: "dashboard-checks", state: "pass" }], ["python-checks", "dashboard-checks"]), "pending");
    assert.equal(summarizeChecks([{ name: "python-checks", state: "pass" }, { name: "dashboard-checks", state: "pass" }], ["python-checks", "dashboard-checks"]), "passed");
    assert.equal(summarizeChecks([{ name: "python-checks", state: "fail" }], ["python-checks", "dashboard-checks"]), "failed", "a required check's failure is known at once");
    assert.equal(summarizeChecks([{ name: "dashboard-checks", state: "fail" }], ["python-checks"]), "pending", "a check the policy does not require decides nothing (ADR-095)");
  });

  it("returns failed when any check failed, even if others are still pending", () => {
    const checks: PrCheck[] = [{ name: "build", state: "fail" }, { name: "test", state: "pending" }];
    assert.equal(summarizeChecks(checks), "failed");
  });
});

describe("formatFailingChecksFeedback", () => {
  it("lists only the failing checks by name", () => {
    const checks: PrCheck[] = [
      { name: "build", state: "pass" },
      { name: "test", state: "fail", link: "http://example.com/run/1" },
      { name: "lint", state: "fail" },
    ];
    const feedback = formatFailingChecksFeedback(checks);
    assert.match(feedback, /- test \(http:\/\/example\.com\/run\/1\)/);
    assert.match(feedback, /- lint$/m);
    assert.doesNotMatch(feedback, /Failing tests|The end of its log/, "nothing read from the host: names and links alone");
  });

  it("carries the failure itself when the host gave it: the failing tests by name and the end of the log, under the check they belong to (KT-407)", () => {
    const checks: PrCheck[] = [{ name: "test", state: "fail", link: "http://ci/1" }, { name: "lint", state: "fail" }];
    const many = Array.from({ length: 30 }, (_, i) => `suite › case ${i}`);
    const feedback = formatFailingChecksFeedback(checks, [
      { name: "test", link: "http://ci/1", log_tail: "FAIL src/add.test.ts\n  expected 3, got 4", failed_tests: ["add › adds two numbers"] },
      { name: "lint", link: null, log_tail: "", failed_tests: many },
    ]);
    assert.match(feedback, /- test \(http:\/\/ci\/1\)\n  Failing tests: add › adds two numbers\n\n  The end of its log:\n\n  ```\n  FAIL src\/add\.test\.ts\n    expected 3, got 4\n  ```\n/);
    assert.match(feedback, /- lint\n  Failing tests \(25 of 30\): suite › case 0; /, "a long list is summarised");
    assert.doesNotMatch(feedback, /case 29/);
    assert.match(feedback, /Fix the underlying issue and update the same branch\.$/);
    assert.ok(!feedback.includes("- build"), "a passing check must not appear in the failure feedback");
  });
});

describe("which checks decide a pull request (ADR-095)", () => {
  const checks: PrCheck[] = [
    { name: "code-tests", state: "pass" },
    { name: "Deploy Staging / GKE", state: "fail", link: "https://example.test/run/1" },
    { name: "labeler", state: "pending" },
  ];
  it("counts only the checks the policy requires, so a failing deploy or a waiting bot never loops the agent", () => {
    assert.equal(summarizeChecks(checks, ["code-tests"]), "passed");
    assert.deepEqual(decisiveChecks(checks, ["code-tests"]).map((c) => c.name), ["code-tests"]);
  });
  it("still waits for a required check that has not reported, and fails on a required one that failed", () => {
    assert.equal(summarizeChecks(checks, ["code-tests", "e2e"]), "pending");
    assert.equal(summarizeChecks(checks, ["Deploy Staging / GKE"]), "failed");
  });
  it("with no required check, every reported check decides, as before", () => {
    assert.equal(summarizeChecks(checks), "failed");
  });
});

// ADR-097: a run cancelled for a newer one, and a reusable workflow's jobs, are read as the host means them.
describe("cancelled runs and reusable workflows (ADR-097)", () => {
  it("drops a cancelled run of a check that ran again, and never counts one as a failure", () => {
    const checks: PrCheck[] = [{ name: "ci", state: "cancelled" }, { name: "ci", state: "pass" }];
    assert.equal(summarizeChecks(checks, ["ci"]), "passed");
    assert.equal(summarizeChecks(checks), "passed");
    assert.deepEqual(decisiveChecks(checks, ["ci"]).map((c) => c.state), ["pass"]);
  });

  it("waits on a required check whose only run was cancelled, and lets an unrequired one decide nothing", () => {
    assert.equal(summarizeChecks([{ name: "ci", state: "cancelled" }], ["ci"]), "pending", "never passed: fail closed");
    assert.equal(summarizeChecks([{ name: "ci", state: "pass" }, { name: "deploy", state: "cancelled" }]), "passed");
  });

  it("keeps two checks of one name in two workflows apart", () => {
    const checks: PrCheck[] = [{ name: "build", state: "cancelled", workflow: "Deploy" }, { name: "build", state: "pass", workflow: "CI" }];
    assert.deepEqual(decisiveChecks(checks, ["build"]).map((c) => [c.workflow, c.state]), [["Deploy", "cancelled"], ["CI", "pass"]]);
  });

  it("reads a reusable workflow's jobs as the gate that calls it", () => {
    assert.equal(namesGate("checks / unit", "checks"), true);
    assert.equal(namesGate("checks-extra", "checks"), false);
    assert.equal(summarizeChecks([{ name: "checks / unit", state: "pass" }, { name: "checks / lint", state: "pending" }], ["checks"]), "pending");
    assert.equal(summarizeChecks([{ name: "checks / unit", state: "pass" }, { name: "checks / lint", state: "fail" }], ["checks"]), "failed");
    assert.equal(summarizeChecks([{ name: "checks / unit", state: "pass" }, { name: "checks / lint", state: "pass" }], ["checks"]), "passed");
  });
});
