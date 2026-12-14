// (FR-EXEC-01, NFR performance, design.md §13.7): a unit's Timeline
// says where its wall-clock went — its agent's sessions, the inspector,
// each check summed over its runs, the wait for the inspector and the
// holdout copy's setup — from its events and evidence alone.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { timeline } from "../../cli/src/floor/timeline.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [STG-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n";

describe("time per stage (KT-251)", () => {
  it("shows the agent's sessions, the inspector, each check with its runs and the setup, on the unit's Timeline", async () => {
    const f = stationProject(KANBAN, { inspector: "      setup_command: \"true\"\n" });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.sh": "grep -qx yes extra.txt\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n" }), writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const events = eventsOf(f.root);
      const t = timeline({ consumerRoot: f.root, runDir: join(runtimeDir(f.root), "runs", events[0]!.run_id), unitId: "STG-1", events, diffs: false, evidenceIds: false });
      const s = t.stages!;
      assert.equal(s.agent_ms, (t.attempts ?? []).reduce((n, a) => n + (a.duration_ms ?? 0), 0));
      assert.equal(typeof s.inspector_ms, "number");
      assert.deepEqual(s.checks.map((c) => [c.gate_id, c.runs]), [["command.test_unit", 2], ["holdout.acceptance", 2], ["test.integrity", 2]]);
      assert.deepEqual(s.setup?.reused, 1, "the second attempt reused the first's install");
      assert.ok(s.total_ms >= s.agent_ms);
    } finally {
      f.cleanup();
    }
  });
});
