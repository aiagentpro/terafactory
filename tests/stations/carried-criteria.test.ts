// (FR-INSPECT-01, FR-PLAN-02, ADR-071, design.md §9.12): the
// inspector must carry what the ticket says done means. Every criterion the
// ticket states must be covered by its criteria.json, and every worked
// example the ticket gives must be used verbatim by a holdout test or rule;
// a gap is named and asked for once more, then the inspection fails typed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { statedCriteria, usesExample, workedExamples } from "../../cli/src/loop/ticket-criteria.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const TICKET = [
  "## Ready",
  "- [CAR-1] Shout",
  "  Make shout() upper-case its input.",
  "  Acceptance criteria",
  '  - shout("hi") returns "HI"',
  "  - empty text gives empty text",
  "  - the build still passes",
  "",
  "## Done",
  "",
].join("\n");

const entry = (id: string, covers: number[], method = "behaviour") => ({ ac_id: id, given: "text", when: "shouted", then: "upper case", priority: "must", method, covers, ...(method === "check" ? { check: "command.test_unit" } : {}) });
// Uses the ticket's example as it is written: the call and its value.
// Fails before the change (no built.txt yet) and uses the ticket's example verbatim.
const GOOD_TEST = `test -f built.txt && node -e 'const shout = (s) => s.toUpperCase(); process.exit(shout("hi") === "HI" ? 0 : 1)'\n`;

function finished(root: string): { result: string; failure_mode?: string; detail?: string } {
  return eventsOf(root).find((e) => e.type === "inspection.finished")!.payload as never;
}

describe("the inspector carries the ticket's own criteria and examples (KT-246)", () => {
  it("asks again naming a criterion the ticket states that its criteria.json dropped, and takes the corrected work", async () => {
    const f = stationProject(TICKET);
    try {
      const inspector = scripted([
        writeFiles({ "holdout/criteria.json": JSON.stringify([entry("AC-1", [1]), entry("AC-2", [3], "check")]), "holdout/AC-1.test.sh": GOOD_TEST }),
        writeFiles({ "holdout/criteria.json": JSON.stringify([entry("AC-1", [1, 2]), entry("AC-2", [3], "check")]), "holdout/AC-1.test.sh": GOOD_TEST }),
      ]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 2);
      assert.match(inspector.prompts[1]!, /criterion 2 the ticket states \("empty text gives empty text"\) is carried by no entry of criteria\.json; name it in that entry's "covers", or, if it is not a criterion, in not-criteria\.json with why/);
      assert.equal(finished(f.root).result, "written");
    } finally {
      f.cleanup();
    }
  });

  it("fails the inspection criteria_dropped when the second turn still drops one", async () => {
    const f = stationProject(TICKET);
    try {
      const inspector = scripted([writeFiles({ "holdout/criteria.json": JSON.stringify([entry("AC-1", [1])]), "holdout/AC-1.test.sh": GOOD_TEST })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      const i = finished(f.root);
      assert.deepEqual([i.result, i.failure_mode], ["failed", "inspection.criteria_dropped"]);
      assert.match(i.detail!, /criterion 2 the ticket states .* criterion 3 the ticket states/);
    } finally {
      f.cleanup();
    }
  });

  it("takes a line the inspector sets aside as not a criterion, with why, and records it (KT-259)", async () => {
    const f = stationProject(TICKET);
    try {
      const inspector = scripted([writeFiles({
        "holdout/criteria.json": JSON.stringify([entry("AC-1", [1]), entry("AC-2", [3], "check")]),
        "holdout/not-criteria.json": JSON.stringify([{ line: 2, why: "a note on style, not a result" }]),
        "holdout/AC-1.test.sh": GOOD_TEST,
      })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 1, "nothing to ask again");
      const i = eventsOf(f.root).find((e) => e.type === "inspection.finished")!.payload as { result: string; set_aside?: unknown };
      assert.deepEqual([i.result, i.set_aside], ["written", [{ line: 2, why: "a note on style, not a result" }]]);
    } finally {
      f.cleanup();
    }
  });

  it("asks again naming a worked example no holdout test uses, and writes the inspection anyway if it is still unused (KT-511)", async () => {
    const f = stationProject(TICKET);
    try {
      const vague = writeFiles({ "holdout/criteria.json": JSON.stringify([entry("AC-1", [1, 2]), entry("AC-2", [3], "check")]), "holdout/AC-1.test.sh": 'test -n "$(shout x)"\n' });
      const inspector = scripted([vague]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /the ticket's example shout\("hi"\) returns "HI" is used by no holdout test or rule; use its values verbatim/);
      assert.deepEqual([finished(f.root).result, finished(f.root).failure_mode], ["written", undefined]);
    } finally {
      f.cleanup();
    }
  });

  it("checks the examples of criteria already in the loop's form too", async () => {
    const f = stationProject('## Ready\n- [CAR-2] Shout\n  AC-1: given text, when it is shouted, then shout("hi") returns "HI" (check: holdout.acceptance).\n\n## Done\n');
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "true\n" }), writeFiles({ "holdout/AC-1.test.sh": GOOD_TEST })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /shout\("hi"\) returns "HI"/);
      assert.equal(finished(f.root).result, "written");
    } finally {
      f.cleanup();
    }
  });
});

describe("worked examples in a ticket's criteria", () => {
  it("reads a call or a quoted input with the value it is, returns, gives, parses to or equals", () => {
    assert.deepEqual(workedExamples('formatMoney(-500) is "-$5.00" and formatMoney(-5, "GBP") is "-£0.05"').map((e) => [e.input, e.expected]), [["formatMoney(-500)", '"-$5.00"'], ['formatMoney(-5, "GBP")', '"-£0.05"']]);
    assert.deepEqual(workedExamples('"$1,234.50" gives 123450; "12" gives 1200').map((e) => [e.input, e.expected]), [['"$1,234.50"', "123450"], ['"12"', "1200"]]);
    assert.deepEqual(workedExamples("'a,\"b,c\",d' parses to [\"a\", \"b,c\", \"d\"]").map((e) => e.expected), ['["a", "b,c", "d"]']);
    assert.deepEqual(workedExamples("Positive amounts are unchanged"), []);
  });

  it("finds an example used in a test whatever its spacing or quotes, and not when a value differs", () => {
    const [ex] = workedExamples('slugify("  Hello,  World! ") returns "hello-world"');
    assert.ok(usesExample("assert.equal(slugify('  Hello,  World! '), 'hello-world');", ex!));
    assert.ok(!usesExample("assert.equal(slugify('Hello World'), 'hello-world');", ex!));
  });

  it("reads the ticket's own criteria from a markdown section or Jira's flattened text", () => {
    assert.deepEqual(statedCriteria("Do it.\n\n## Acceptance criteria\n- A\n2) B\n\n## Notes\nx"), ["A", "B"]);
    assert.deepEqual(statedCriteria("Just do it."), []);
  });
});
