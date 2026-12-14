// ADR-095: a GitHub issue's key is a number, so its criteria are "1-AC1".
// The criteria an agent drafted for issue #1 and #2 on the boutique
// rehearsal were refused at intake because the line parser wanted a letter
// first; each is now written and read back whole.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { criterionLines } from "../../cli/src/services/control.ts";
import { criteriaFromDescription } from "../../cli/src/loop/traceability.ts";
import { proofWords } from "../../cli/src/certify/report.ts";

describe("criteria of a ticket whose key is a number (ADR-095)", () => {
  it("writes and reads back the criteria an agent drafted for GitHub issue 1, commas and parentheses included", () => {
    const lines = criterionLines("1", [
      { given: "a cart whose item quantities sum to exactly 10 (for example one line of 10, or several lines such as 4+3+3)", when: "GetQuote is called", then: "the quote is zero, with 0 units and 0 nanos", check: "holdout.acceptance" },
      { given: "a cart with no items", when: "GetQuote is called", then: "the quote is zero", check: "code-tests" },
    ]);
    assert.equal(lines.length, 2);
    const read = criteriaFromDescription(lines.join("\n"))!;
    assert.deepEqual(read.map((c) => [c.ac_id, c.check, c.then]), [["1-AC1", "holdout.acceptance", "the quote is zero, with 0 units and 0 nanos"], ["1-AC2", "code-tests", "the quote is zero"]]);
  });
});

describe("how a criterion is proven, in a developer's words (ADR-095)", () => {
  it("names an independent test or rule, a project check and a CI job, never a gate id", () => {
    assert.deepEqual(["holdout.acceptance", "holdout.rule", "test.integrity", "command.test_unit", "code-tests"].map(proofWords), [
      "an independent test", "an independent code rule", "no test removed or weakened", "the project's check `test_unit`", "CI job `code-tests`",
    ]);
  });
});

describe("criteria in the forms people and agents write them (ADR-095)", () => {
  const read = (line: string) => criteriaFromDescription(line)?.[0];
  it("reads a list marker, a space before the colon, no commas before when and then, and no given clause", () => {
    assert.deepEqual(read("- AC-1: given a cart, when GetQuote is called, then the quote is zero (check: holdout.acceptance)")?.then, "the quote is zero");
    assert.deepEqual(read("1. AC-2 : given a cart when GetQuote is called then it is zero (check: code-tests)")?.given, "a cart");
    assert.deepEqual(read("* AC-3: when the page loads, then the list shows (check: holdout.acceptance)")?.given, "the current system");
  });
  it("keeps a later then, and commas, inside the outcome", () => {
    const c = read("AC-4: given an open modal, when Save is pressed, then the modal closes, then the list refreshes (check: holdout.acceptance)")!;
    assert.deepEqual([c.when, c.then], ["Save is pressed", "the modal closes, then the list refreshes"]);
  });
  it("still reads nothing from a line that is not a criterion", () => {
    assert.equal(read("Then the user goes home."), undefined);
    assert.equal(read("AC-5: the quote is zero"), undefined);
  });
});
