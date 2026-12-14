// (ADR-092): the loop times the phases no other event times —
// preparing the workspace, publishing, certification — as unit.phase_timed,
// and the floor's "Where the time went" sums them with the wait to start.
// Real git, kanban.md and the none adapters, through runOnce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildUnitDetail } from "../../cli/src/floor/unit-detail.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

/** The none agent, writing the file the ticket asks for so there is a change to publish and certify. */
function writingAgent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, dg) => {
      writeFileSync(join(w, "built.txt"), "ok\n");
      return none.run(u, w, p, dg);
    },
    resume: (i, p) => none.resume(i, p),
    stop: (i) => none.stop(i),
    events: (i) => none.events(i),
  };
}

describe("the loop times where a ticket's time goes (KT-459)", () => {
  it("records the workspace, publishing and certification once each, before any later state, and the floor shows them with the wait to start", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      intake({ consumerRoot: repo.root, sourceKey: trackerSourceKey("kanban", "CERT-1"), deliveryId: "floor-CERT-1", title: "Write built.txt" });
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: writingAgent() });
      const events = loadFactoryEvents(repo.root).filter((e) => e.unit_id === "CERT-1");
      const timed = events.filter((e) => e.type === "unit.phase_timed");
      assert.deepEqual(timed.map((e) => (e.payload as { phase: string }).phase), ["workspace", "publish", "certify"]);
      for (const e of timed) assert.ok(Number.isInteger((e.payload as { duration_ms: number }).duration_ms), "whole milliseconds");
      const index = (type: string, phase?: string) => events.findIndex((e) => e.type === type && (phase === undefined || (e.payload as { phase?: string }).phase === phase));
      assert.ok(index("unit.phase_timed", "workspace") < index("attempt.started"), "the workspace is ready before the agent starts");
      assert.ok(index("unit.phase_timed", "certify") > index("certify.decided"), "certification is timed to its end");

      const state = projectFactoryState(loadFactoryEvents(repo.root), { now: new Date() });
      assert.equal(state.units["CERT-1"]?.state, "certified", "the timing changes no unit state");
      const stages = buildUnitDetail("CERT-1", { consumerRoot: repo.root, state, roles: ["engineering_lead"], subject: { own: true }, audit: () => undefined })!.sections.timeline.stages!;
      assert.equal(typeof stages.waiting_ms, "number");
      assert.deepEqual(Object.keys(stages.phases ?? {}).sort(), ["certify_ms", "publish_ms", "workspace_ms"]);
    } finally {
      repo.cleanup();
    }
  });
});
