// (FR-INSPECT-01, FR-EXEC-02, design.md §9.12): an inspector
// session has a time and tool-call budget. One that goes round in circles
// is stopped, what it wrote by then is judged criterion by criterion
// (ADR-095), and it is asked for no correction; it never holds the unit.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runOnce, type LiveUnits } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [BUD-1] Build it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: command.test_unit).\n\n## Done\n";

/** An inspector that reports `calls` tool calls as an agent's client would, then works on until it is stopped. */
const looping = (calls: number) => (live: LiveUnits): HarnessClient => {
  const none = new NoneHarnessClient();
  return {
    run: async (unitId, worktree, _prompt, _digest, signal) => {
      writeFiles({ "holdout/AC-1.test.sh": "true\n" })(worktree);
      for (let i = 0; i < calls; i++) live.get(unitId)?.recorder.push("[tool-call] bash");
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) return reject(new Error("stopped"));
        signal?.addEventListener("abort", () => reject(new Error("stopped")));
      });
    },
    resume: (id, p) => none.resume(id, p), stop: (id) => none.stop(id), events: (id) => none.events(id),
  };
};

function finished(root: string): { result: string; failure_mode?: string; detail?: string; tests: string[] } {
  return eventsOf(root).find((e) => e.type === "inspection.finished")!.payload as never;
}

describe("the inspector's budget (KT-247)", () => {
  it("stops a session past its tool calls, keeps what it wrote by then, and certifies the unit", async () => {
    const f = stationProject(KANBAN, { inspector: "      max_tool_calls: 5\n" });
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: looping(6) });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED", "the inspector never holds the unit");
      const i = finished(f.root);
      assert.deepEqual([i.result, i.failure_mode], ["written", undefined], "what it wrote before its budget ran out is judged, not thrown away");
    } finally {
      f.cleanup();
    }
  });

  it("stops a session past its time limit", async () => {
    const f = stationProject(KANBAN, { inspector: "      time_limit_minutes: 0.002\n" });
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: looping(0) });
      const i = finished(f.root);
      assert.deepEqual([i.result, i.failure_mode], ["written", undefined], "stopped at its time, with what it wrote kept");
    } finally {
      f.cleanup();
    }
  });

  it("lets a session within budget finish as before", async () => {
    const f = stationProject(KANBAN, { inspector: "      max_tool_calls: 5\n" });
    try {
      const within = (live: LiveUnits): HarnessClient => {
        const inner = scripted([writeFiles({ "holdout/AC-1.test.sh": "true\n" })]);
        return { ...inner, run: async (u, w, p, d, s) => { for (let i = 0; i < 5; i++) live.get(u)?.recorder.push("[tool-call] read"); return inner.run(u, w, p, d, s); } };
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: within });
      assert.equal(finished(f.root).result, "written");
    } finally {
      f.cleanup();
    }
  });

  it("defaults to the builder's turn bound and two hundred tool calls, and refuses a budget on the builder (ADR-092)", async () => {
    const f = stationProject(KANBAN);
    try {
      const config = await loadConfig(f.root, REPO_ROOT);
      assert.deepEqual(config.factory.stations.find((s) => s.role === "inspector")!.budget, { timeLimitMs: config.factory.timeout_minutes * 60_000, maxToolCalls: 200 });
      assert.equal(config.factory.stations.find((s) => s.role === "builder")!.budget, undefined);
      const file = join(f.root, "agentic.config.yaml");
      writeFileSync(file, readFileSync(file, "utf8").replace(/^factory:\n/m, "factory:\n  timeout_minutes: 90\n"));
      const longer = await loadConfig(f.root, REPO_ROOT);
      assert.equal(longer.factory.stations.find((s) => s.role === "inspector")!.budget!.timeLimitMs, 90 * 60_000);
    } finally {
      f.cleanup();
    }
    const g = stationProject(KANBAN, { inspector: "    builder:\n      time_limit_minutes: 5\n" });
    try {
      await assert.rejects(loadConfig(g.root, REPO_ROOT), /\/factory\/stations\/builder: must NOT have additional properties \(got: \{"time_limit_minutes":5\}\)/);
    } finally {
      g.cleanup();
    }
  });
});
