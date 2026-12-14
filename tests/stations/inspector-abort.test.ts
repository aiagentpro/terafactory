// ACQA-16: a ticket the builder says it cannot build halted at once, but the
// pass waited for the inspector's session to finish first, holding the
// line's slot for minutes for proofs nobody would run. The inspector's
// session now ends when the unit does, for a unit that had no change to check.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { startProductPlan } from "../../cli/src/services/product-plan.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [ABT-1] Tag and archive the legacy state\n  AC-1: given the legacy state, when it is archived, then a tag marks it (check: holdout.acceptance).\n\n## Done\n";
const REFUSAL = "schema_version: 2\ncategory: access_needed\nreason: This needs a git tag and a branch on the remote, and this session cannot create either.\nquestions:\n  - Who can create the tag?\nlooked_at:\n  - the ticket\nconflicts_with: the sandbox, which is read-only for refs\n";

/** An inspector whose session never ends on its own: it ends only when it is stopped, as a real session does. */
function hanging(): HarnessClient & { stopped: boolean; started: boolean } {
  const none = new NoneHarnessClient();
  const client = {
    stopped: false,
    started: false,
    run: (_u: string, _w: string, _p: string, _d: string, signal?: AbortSignal) => new Promise<never>((_, reject) => {
      client.started = true;
      // Without the abort the test would sit here: a safety net a minute out names the failure instead.
      const net = setTimeout(() => reject(new Error("the inspector was never stopped")), 60_000);
      signal?.addEventListener("abort", () => { clearTimeout(net); client.stopped = true; reject(new Error("stopped")); }, { once: true });
    }),
    resume: (id: string, p: string) => none.resume(id, p),
    stop: (id: string) => none.stop(id),
    events: (id: string) => none.events(id),
  };
  return client as unknown as HarnessClient & { stopped: boolean; started: boolean };
}

describe("the inspector's session ends with a unit that has nothing to check (ACQA-16)", () => {
  it("halts ticket_not_buildable without waiting for the inspector, and stops its session", async () => {
    const f = stationProject(KANBAN, {});
    try {
      const inspector = hanging();
      const builder = scripted([writeFiles({ "cannot-build.yaml": REFUSAL })]);
      const began = Date.now();
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "ticket_not_buildable");
      assert.equal(inspector.started, true, "the inspector had begun");
      assert.equal(inspector.stopped, true, "and was stopped when the unit ended");
      assert.ok(Date.now() - began < 45_000, "the pass did not wait for it");
      const finished = eventsOf(f.root).filter((e) => e.type === "inspection.finished").map((e) => (e.payload as { failure_mode?: string }).failure_mode);
      assert.deepEqual(finished, ["inspection.unit_ended"], "on record, typed, so no one reads it as a defect of the proofs");
    } finally {
      f.cleanup();
    }
  });

  it("never starts an inspector on a planning unit, which writes a plan and no code (KT-736)", async () => {
    const f = stationProject("## Backlog\n\n## Ready\n\n## Done\n", {});
    try {
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: "A web app where branch staff look up a customer's cards and freeze a lost one.", activeState: "Ready", confirmed: true });
      const story = (ref: string, deps: string[]) => `  - ref: ${ref}\n    title: Story ${ref}\n${deps.length ? `    depends_on: [${deps.join(", ")}]\n` : ""}    acceptance_criteria:\n      - { ac_id: ${ref.toUpperCase()}-1, given: a fresh install, when: staff open it, then: it answers, priority: must, check: holdout.acceptance }\n    predicted_files: [src/${ref}.ts]\n    risk: { level: low }\n`;
      const inspector = hanging();
      const builder = scripted([writeFiles({ "unit-plan.yaml": `schema_version: 1\nparent: ${unit}\nchildren:\n${story("skeleton", [])}${story("freeze", ["skeleton"])}` })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched.find((d) => d.identifier === unit)?.kind, "decomposed");
      assert.equal(inspector.started, false, "no inspector session for a plan");
      assert.deepEqual(eventsOf(f.root).filter((e) => e.type === "inspection.finished" && e.unit_id === unit), []);
    } finally {
      f.cleanup();
    }
  });
});
