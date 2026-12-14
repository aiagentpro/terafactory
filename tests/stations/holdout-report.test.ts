// (FR-CERT-04, design.md §9.6): the report shows each holdout
// criterion by its own outcome. The holdout gate fails as a whole when any
// criterion does; that never makes a criterion the change met read as failed.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { buildReport } from "../../cli/src/certify/report.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [REP-2] Drop two calls\n  AC-1: given the code, when it ships, then nothing calls legacy_call (check: holdout.rule).\n  AC-2: given the code, when it ships, then nothing calls old_call (check: holdout.rule).\n\n## Done\n";
const rule = (acId: string, pattern: string) => JSON.stringify({ schema_version: 1, ac_id: acId, must_be: "absent", pattern, paths: ["src/**"] });

describe("the report's holdout criteria (KT-250)", () => {
  it("shows a criterion the change met as proven even when another fails the holdout gate", async () => {
    const f = stationProject(KANBAN, { files: { "src/app.sh": "legacy_call\nold_call\n" }, maxAttempts: 1 });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.rule.json": rule("AC-1", "legacy_call"), "holdout/AC-2.rule.json": rule("AC-2", "old_call") })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n", "src/app.sh": "old_call\n" })]), inspectorHarness: inspector });
      const events = eventsOf(f.root);
      const report = buildReport(f.root, join(runtimeDir(f.root), "runs", events[0]!.run_id), "REP-2", events);
      assert.deepEqual(report.criteria.map((c) => [c.ac_id, c.status, c.holdout]), [["AC-1", "proven", "PASS"], ["AC-2", "failed", "FAIL"]]);
    } finally {
      f.cleanup();
    }
  });
});
