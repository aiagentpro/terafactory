// A criterion's check is one check under either of its names (
// ACQA-101): a criterion naming command.python-checks is proven by the CI
// job python-checks that ran, and the other way round; a check that ran
// under neither name proves nothing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { certifyCase } from "./corpus.ts";

const run = (check: string, ran: string) => certifyCase({
  case: `criterion ${check}, ran ${ran}`,
  evidence_outcomes: [{ gate_id: ran, outcome: "PASS" }],
  policy_required_gates: [ran],
  acceptance_criteria: [{ ac_id: "AC-1", priority: "must", check }],
} as never);

describe("a criterion's check under either of its names", () => {
  it("is proven by the CI job when it names the command, and by the command when it names the job", () => {
    assert.equal(run("command.python-checks", "python-checks").decision.verdict, "CERTIFIED");
    assert.equal(run("python-checks", "command.python-checks").decision.verdict, "CERTIFIED");
  });

  it("is not proven by another check", () => {
    const e = run("command.lint", "python-checks");
    assert.notEqual(e.decision.verdict, "CERTIFIED");
    assert.ok(e.decision.reasons.some((r) => r.kind === "criterion_check_not_run"));
  });
});
