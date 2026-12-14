// (FR-INSPECT-01, design.md §9.12): a holdout file is named after
// its criterion — the id, then `.` or `_`, so pytest's `<id>_test.py` counts.
// A criterion left with no holdout file is named and asked for once more,
// then the inspection fails tests_missing; it is never silently NOT_RUN.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, evidenceOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [NAM-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n  AC-2: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n\n## Done\n";
const RULE = JSON.stringify({ schema_version: 1, ac_id: "AC-2", must_be: "absent", pattern: "legacy_call", paths: ["src/**"] });
const BUILT = { "built.txt": "ok\n", "extra.txt": "yes\n", "src/app.sh": "echo ok\n" };

function finished(root: string): { result: string; failure_mode?: string; detail?: string; tests: string[] } {
  return eventsOf(root).find((e) => e.type === "inspection.finished")!.payload as never;
}

describe("holdout file names (KT-250)", () => {
  it("takes a test named <id>_test as the criterion's own", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" } });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1_test.sh": "grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles(BUILT)]), inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 1, "nothing to ask again");
      assert.deepEqual((evidenceOf(f.root, "holdout.acceptance")[0]!.summary as { criteria: { ac_id: string; outcome: string }[] }).criteria.map((c) => [c.ac_id, c.outcome]), [["AC-1", "PASS"]]);
    } finally {
      f.cleanup();
    }
  });

  // ADR-097 (acme-site #3): the inspector proved a criterion asked of a test with a rule, and it was judged test_missing.
  it("takes a rule the inspector wrote for a criterion asked of a test as its proof, judged under the criterion's own gate", async () => {
    const kanban = "## Ready\n- [NAM-2] Drop the legacy call\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.acceptance).\n\n## Done\n";
    const f = stationProject(kanban, { files: { "src/app.sh": "legacy_call\n" } });
    try {
      const rule = JSON.stringify({ schema_version: 1, ac_id: "AC-1", must_be: "absent", pattern: "legacy_call", paths: ["src/**"] });
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": rule })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n", "src/app.sh": "echo ok\n" })]), inspectorHarness: inspector });
      assert.equal(inspector.prompts.length, 1, "the rule is its proof: nothing to ask again");
      assert.deepEqual((evidenceOf(f.root, "holdout.acceptance")[0]!.summary as { criteria: { ac_id: string; outcome: string; base?: string }[] }).criteria.map((c) => [c.ac_id, c.outcome, c.base]), [["AC-1", "PASS", "FAIL"]]);
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
    } finally {
      f.cleanup();
    }
  });

  it("asks again naming a criterion with no holdout file, and takes the corrected work", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" } });
    try {
      const inspector = scripted([
        writeFiles({ "holdout/test_one.sh": "grep -qx yes extra.txt\n", "holdout/AC-2.rule.json": RULE }),
        writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" }),
      ]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles(BUILT)]), inspectorHarness: inspector });
      assert.match(inspector.prompts[1]!, /criterion AC-1 has no holdout file; write a test file holdout\/AC-1\.<ext> or holdout\/AC-1_test\.<ext>/);
      assert.equal(finished(f.root).result, "written");
    } finally {
      f.cleanup();
    }
  });

  it("writes the inspection and judges the criterion left without a file NOT_RUN when the second turn still leaves one (KT-511)", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\n" } });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles(BUILT)]), inspectorHarness: inspector });
      const i = finished(f.root);
      assert.deepEqual([i.result, i.failure_mode], ["written", undefined]);
      assert.match(inspector.prompts[1]!, /criterion AC-2 has no holdout file; write holdout\/AC-2\.rule\.json/);
    } finally {
      f.cleanup();
    }
  });
});
