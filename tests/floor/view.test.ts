// The floor view never serves more of a unit's gates than the viewer's
// grant allows, per attempt as for the unit (design.md §13.4, ADR-048).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";

const state: FactoryState = {
  ...projectFactoryState([], { now: new Date("2026-09-28T12:00:00Z") }),
  units: {
    U1: {
      run_id: "R1", state: "verifying", station: "Testing",
      gates: { "test.unit": { outcome: "PASS", evidence_id: "E2" } },
      attempts: [
        { attempt_no: 1, terminal_state: "completed", cost: { tokens_in: 1, tokens_out: 1, usd: 0 }, gates: { "test.unit": { outcome: "FAIL", evidence_id: "E1" } } },
        { attempt_no: 2, terminal_state: "completed", gates: { "test.unit": { outcome: "PASS", evidence_id: "E2" } } },
      ],
    },
  },
};

describe("floor view: gates per attempt", () => {
  it("gives an operator each attempt's outcomes, never its evidence ids", () => {
    const view = floorViewFor(state, ["engineering_lead"], () => ({}));
    assert.deepEqual(view.units["U1"]!.attempts!.map((a) => a.gates), [{ "test.unit": { outcome: "FAIL" } }, { "test.unit": { outcome: "PASS" } }]);
    assert.doesNotMatch(JSON.stringify(view), /"E1"|"E2"/);
  });

  it("gives a requester who is also a manager the requester's gate outcomes, per attempt as for the unit (ADR-113)", () => {
    // Requester of the ticket (outcomes in summary) and manager (aggregates only): the manager role takes nothing away.
    const view = floorViewFor(state, ["stakeholder", "executive"], () => ({ own: true }));
    const unit = view.units["U1"]!;
    assert.notDeepEqual(unit.gates, {});
    assert.ok(Object.values(unit.gates ?? {}).every((g) => Object.keys(g).join() === "outcome"), "outcomes only, no evidence ids");
    assert.equal(unit.attempts![0]!.cost?.tokens_in, 1, "the rest of the attempt is kept");
  });
});

describe("the unit page's own unit summary follows the board's rule", () => {
  it("never carries evidence ids, and the activity line and agent output only for transcript readers", async () => {
    const { buildUnitDetail } = await import("../../cli/src/floor/unit-detail.ts");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "tera-unitview-"));
    try {
      const withTranscript: FactoryState = { ...state, units: { U1: { ...state.units["U1"]!, activity: { kind: "message", text: "working", at: "2026-09-28T11:00:00Z" }, agent_output: ["Error: not logged in"] } } };
      const detail = (roles: ("stakeholder" | "engineering_lead")[]) => buildUnitDetail("U1", { consumerRoot: root, state: withTranscript, roles, subject: { own: true }, audit: () => undefined })!;
      const requester = JSON.stringify(detail(["stakeholder"]).unit);
      assert.doesNotMatch(requester, /"E1"|"E2"|working|not logged in/);
      const operator = detail(["engineering_lead"]).unit;
      assert.doesNotMatch(JSON.stringify(operator.gates), /E2/, "evidence ids live in the gated sections, not the summary");
      assert.deepEqual([operator.activity?.text, operator.agent_output], ["working", ["Error: not logged in"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
