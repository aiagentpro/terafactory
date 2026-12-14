// a change held only for a person's signature is shown as awaiting
// approval, with the roles it waits for and the way to sign, not among the
// stops; a held change that lacks anything else stays a stop.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { approvalText, boardView } from "../../floor-client/src/board.ts";
import { Board } from "../../floor-client/src/components/Board.tsx";
import { andonInbox } from "../../floor-client/src/views.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";

const EMPTY: FactoryState = projectFactoryState([], { now: new Date("2026-10-10T12:00:00.000Z") });
const halted = (extra: object): FactoryState["units"][string] => ({
  run_id: "r1", state: "halted", station: "Testing", halted_from: "verifying",
  halt: { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["resume"], at: "2026-10-10T11:00:00.000Z" }, ...extra,
} as FactoryState["units"][string]);
const STATE: FactoryState = {
  ...EMPTY,
  runs: { r1: { source: "tracker:jira:ACQA-101", title: "Make discovery independent of selector health", started_at: "2026-10-10T10:00:00.000Z" } as FactoryState["runs"][string] },
  units: {
    "ACQA-101": halted({ awaiting_approval: { roles: ["change_approver"], since: "2026-10-10T11:00:00.000Z" } }),
    "ACQA-81": halted({}),
  },
};

describe("awaiting approval on the board (KT-410)", () => {
  it("puts a change held only for a signature in Awaiting approval, and keeps any other hold a stop", () => {
    const view = boardView(STATE);
    assert.deepEqual(view.approvals.map((c) => [c.unitId, c.awaitingApproval]), [["ACQA-101", ["change_approver"]]]);
    assert.deepEqual(Object.values(view.andon).flat().map((c) => c!.unitId), ["ACQA-81"]);
    assert.equal(view.headline.stops, 1, "waiting for approval is not a stop");
    const html = renderToString(<Board view={view} />);
    assert.match(html, /Awaiting approval \(1\)[\s\S]*ACQA-101[\s\S]*Waiting for the change approver to sign[\s\S]*href="[^"]*\/units\/ACQA-101#sign"[^>]*>Review and sign/);
  });

  it("lists it in the inbox as an approval, not a stop", () => {
    assert.deepEqual(andonInbox(STATE).map((i) => [i.unitId, i.kind, i.cause]), [["ACQA-101", "approval", "Waiting for the change approver to sign"], ["ACQA-81", "stopped", "Its checks did not certify it"]]);
  });

  it("names several roles in words", () => {
    assert.equal(approvalText(["risk_owner", "compliance_officer"]), "Waiting for the risk owner and compliance officer to sign");
  });
});
