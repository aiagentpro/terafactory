// (FR-INSPECT-01, ADR-071): the inspector's proofs
// run on the base before the inspection is kept. A proof that already passes,
// a keep that does not hold, or a test that breaks in its own setup is named
// to the inspector on each of its correction turns; what is still unsound
// stops the unit before it publishes, never the builder's to fix.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [BASE-1] Say ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n";
const PROVES = "grep -qx ok built.txt\n";
// What unittest.mock prints when the name a test patches does not exist (AW-100).
const BROKEN = "name=attribute; echo \"AttributeError: <module 'app.routes'> does not have the $name 'helper'\"; exit 1\n";

type Criterion = { ac_id: string; outcome: string; reason?: string };
const criteria = (root: string) => (evidenceOf(root, "holdout.acceptance").at(-1)!.summary as { criteria: Criterion[] }).criteria;
const feedback = (root: string) => eventsOf(root).filter((e) => e.type === "attempt.feedback").map((e) => (e.payload as { text: string }).text).join("\n");

describe("the inspector proves its own tests on the base (KT-263)", () => {
  it("names a proof that already passes before any change, and keeps the corrected one", async () => {
    const f = stationProject(KANBAN);
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "true\n" }), writeFiles({ "holdout/AC-1.test.sh": PROVES })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /holdout\/AC-1\.test\.sh already passes before any change, so it proves nothing about AC-1/);
      assert.deepEqual(criteria(f.root).map((c) => [c.ac_id, c.outcome]), [["AC-1", "PASS"]]);
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
    } finally {
      f.cleanup();
    }
  });

  it("names a test that breaks in its own setup, and never sends it to the builder when it stays broken", async () => {
    const f = stationProject(KANBAN, { maxAttempts: 2 });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": BROKEN })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /holdout\/AC-1\.test\.sh breaks in its own setup instead of checking AC-1; before any change it said:\n\n {4}AttributeError: <module 'app\.routes'> does not have the attribute 'helper'/);
      assert.equal(builder.prompts.length, 1, "no attempt spent on the inspector's broken test");
      assert.doesNotMatch(feedback(f.root), /AC-1/);
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified", "unproven, so not certified; the builder is never blamed (KT-503, KT-511)");
      const halted = eventsOf(f.root).find((e) => e.type === "unit.halted")!.payload as { recovery_actions: string[] };
      assert.deepEqual(halted.recovery_actions, ["correct_input", "change_policy", "repair_environment"]);
    } finally {
      f.cleanup();
    }
  });

  it("asks the inspector to make tests whose program is not installed runnable, then lets the certificate say what was left untested, with no feedback and no attempt spent (KT-382, ACQA-101, ADR-097)", async () => {
    const f = stationProject(KANBAN, { maxAttempts: 3 });
    try {
      // As ACQA-101's inspection ran: "sh: 1: poetry: not found".
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "poetry-not-installed-here run pytest\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.deepEqual(criteria(f.root).map((c) => [c.ac_id, c.outcome, c.reason]), [["AC-1", "INCONCLUSIVE", "tool_missing"]], "nothing was tested: never a FAIL");
      assert.equal(builder.prompts.length, 1, "the builder is not sent back to fix code that is not at fault");
      assert.doesNotMatch(feedback(f.root), /AC-1/);
      assert.match(inspector.prompts[1] ?? "", /## Your proofs could not run[\s\S]*AC-1 \(a program it runs is not installed, or not at the version the project needs\)/, "the inspector is asked to make them runnable");
      assert.equal(dispatched[0]!.kind, "halted");
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified", "on to certification, which says what was left untested");
      assert.match(dispatched[0]!.kind === "halted" ? dispatched[0]!.detail : "", /^ready for review: the project's own checks passed, but the independent tests could not settle AC-1, so it is not certified/);
    } finally {
      f.cleanup();
    }
  });

  it("names a keep that does not hold before the change", async () => {
    const f = stationProject("## Ready\n- [BASE-2] Keep it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n  AC-2: given the code, when it ships, then the install script stays (check: holdout.acceptance).\n\n## Done\n");
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": PROVES, "holdout/AC-2.test.sh": "test -f scripts/install.sh\n", "holdout/keeps.json": JSON.stringify(["AC-2"]) })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /holdout\/AC-2\.test\.sh is a keep, but it does not hold before the change/);
    } finally {
      f.cleanup();
    }
  });

  it("a criterion that reads as 'stays the same' is told to the inspector as a keep, and a characterization test listed as one is kept, not proof of the change", async () => {
    const f = stationProject("## Ready\n- [BASE-3] Add ok\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n  AC-2: given the install script, when the build runs, then it stays the same as before (check: holdout.acceptance).\n\n## Done\n");
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": PROVES, "holdout/AC-2.test.sh": "test -f agentic.config.yaml\n", "holdout/keeps.json": JSON.stringify(["AC-2"]) })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[0]!, /- AC-2 \(must; write a test; reads as a keep: write a characterization test of today's behaviour, which passes before the change, and list this id in holdout\/keeps\.json\)/);
      assert.doesNotMatch(inspector.prompts[0]!, /- AC-1 \([^)]*reads as a keep/);
      assert.equal(inspector.prompts.length, 1, "nothing more was asked of it");
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
    } finally {
      f.cleanup();
    }
  });

  it("a passing proof of a criterion that reads as a keep, left unlisted, is named with how to list it, and is never taken as a keep on the words alone", async () => {
    const f = stationProject("## Ready\n- [BASE-4] Keep\n  AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n  AC-2: given the install script, when the build runs, then it is unchanged (check: holdout.acceptance).\n\n## Done\n");
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": PROVES, "holdout/AC-2.test.sh": "test -f agentic.config.yaml\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /AC-2\.test\.sh already passes before any change.*AC-2 reads as a keep, so if it is one, list AC-2 in holdout\/keeps\.json/);
      assert.deepEqual(criteria(f.root).filter((c) => c.ac_id === "AC-2").map((c) => [c.outcome, c.reason]), [["INCONCLUSIVE", "passes_on_base"]], "still fail-closed: unlisted, it proves nothing");
    } finally {
      f.cleanup();
    }
  });

  it("asks nothing more of an inspection whose proofs fail on the base and pass on the change", async () => {
    const f = stationProject(KANBAN);
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": PROVES })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 1);
    } finally {
      f.cleanup();
    }
  });
});
