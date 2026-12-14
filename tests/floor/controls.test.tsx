// (W6-FLOOR-004): the floor shows only the closed action set, only
// to roles that may use it, and pauses it while the feed is not live.
// docs/design.md §8.5, §13.7; FR-FLOOR-04 (today's control set; ADR-063 lets stories add more).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { FloorView } from "../../floor-client/src/components/App.tsx";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import { RequesterView } from "../../floor-client/src/components/Personas.tsx";
import { PAUSED_REASON, RecoveryControls, resultText } from "../../floor-client/src/components/Controls.tsx";
import type { Me, Shell } from "../../floor-client/src/api.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import { seedSampleFloor } from "./sample-floor.ts";

const OPERATOR: Me = { id: "op", roles: ["admin", "engineering_lead"], provider: "local", actions: { stop_unit: true, stop_line: true, recover: true, add_work: true }, work_entry: "kanban" };
const MANAGER: Me = { id: "mgr", roles: ["executive"], provider: "local", actions: { stop_unit: false, stop_line: false, recover: false, add_work: false } };
const buttons = (html: string): string[] => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]!);
// Controls not built yet (ADR-063 lets a story add any of them; drag-and-drop intake is tested in backlog-board.test.tsx).
const FORBIDDEN = /approve|merge|comment|message the agent|reassign/i;

describe("floor controls", () => {
  let root: string;
  let state: FactoryState;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-controls-"));
    seedSampleFloor(root);
    state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date() }), ["engineering_lead"], () => ({}));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("offers an operator on the board add work, stop the line and one next step per stopped unit, with every option a link away", () => {
    const html = renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: 0 }} me={OPERATOR} shell={shellWith({ running: true, state: "waiting" })} />);
    const labels = buttons(html).filter((b) => !/Dark|Light/.test(b));
    assert.deepEqual(labels, ["Add work", "Stop the line", "Change policy", "Correct input"], "the first recovery each stop names, and no forms on the card");
    assert.match(html, /<a class="andon-card__more" href="\/units\/KT-201#recover">All options \(4\) →<\/a>/);
    assert.doesNotMatch(html, FORBIDDEN);
  });

  it("offers the closed set on the unit page: each named recovery, give back, and clarify where correct_input is named", () => {
    const html = renderToString(<RecoveryControls unitId="KT-201" actions={["correct_input", "change_policy"]} haltCode="attempts_exhausted" allowed={OPERATOR.actions!} paused={false} />);
    assert.match(html, /id="recover"/);
    assert.deepEqual(buttons(html).sort(), ["Change policy", "Clarify ticket", "Correct input", "Give back"]);
    assert.doesNotMatch(html, FORBIDDEN);
  });

  it("offers a role without grants no controls at all", () => {
    const html = renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: 0 }} me={MANAGER} />);
    assert.deepEqual(buttons(html).filter((b) => !/Dark|Light/.test(b)), []);
  });

  it("pauses every control while reconnecting and says what still works", () => {
    const html = renderToString(<FloorView feed={{ kind: "reconnecting", view: state, receivedAt: 0 }} me={OPERATOR} />);
    assert.ok(html.includes(PAUSED_REASON));
    const controls = [...html.matchAll(/<button[^>]*class="action__button[^"]*"[^>]*>/g)].map((m) => m[0]);
    assert.ok(controls.length > 0);
    for (const b of controls) assert.match(b, /disabled/, b);
    // A person need not wait for the backoff: the banner offers to reopen the stream now.
    assert.match(renderToString(<FloorView feed={{ kind: "reconnecting", view: state, receivedAt: 0 }} me={OPERATOR} onReconnect={() => undefined} />), /<button[^>]*>Reconnect now<\/button>/);
  });

  it("offers Add work on a networked tracker too, which creates the issue there, and says how else work enters (KT-201)", () => {
    const html = renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: 0 }} me={{ ...OPERATOR, work_entry: "tracker" }} />);
    assert.match(html, /Add work here to create it in your tracker, drag a ticket from Backlog onto Planned, or assign it to terafactory in your tracker\./);
    assert.ok(buttons(html).includes("Add work"));
  });

  it("offers Start the line, which resumes what a person stopped, once the line is stopped", () => {
    const stopped: FactoryState = { ...state, units: { ...state.units, "KT-203": { ...state.units["KT-203"]!, state: "halted", halt: { halt_code: "operator_stop", gate: null, loop_count: 0, recovery_actions: ["resume"] } } } };
    const html = renderToString(<FloorView feed={{ kind: "live", view: stopped, receivedAt: 0 }} me={OPERATOR} shell={shellWith({ running: false })} />);
    assert.ok(buttons(html).includes("Start the line (resumes 1)"));
  });

  it("shows exactly one of Start the line and Stop the line, from the line's state (KT-156)", () => {
    const line = (l: NonNullable<Shell["line"]>) => buttons(renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: 0 }} me={OPERATOR} shell={shellWith(l)} />)).filter((b) => /the line/.test(b));
    assert.deepEqual(line({ running: false }), ["Start the line"], "idle: start only");
    assert.deepEqual(line({ running: true, state: "running" }), ["Stop the line"], "running: stop only");
    assert.deepEqual(line({ running: true, state: "paused" }), ["Start the line"], "paused by a person: start (which resumes) only");
  });

  it("shows a stopped unit's recoveries and a running unit's stop on the unit page", () => {
    const sections = Object.fromEntries(["report", "spec", "gates", "inspection", "timeline", "transcript", "instructions", "diff", "evidence", "halt_log", "plan", "memory"].map((s) => [s, { status: "not_recorded" }])) as UnitDetail["sections"];
    const base = { schema_version: 1, unit_id: "KT-201", run_id: "RUN-KT-201", source: "tracker:jira:KT-201", sections } as const;
    const halted: UnitDetail = { ...base, unit: state.units["KT-201"]! };
    assert.deepEqual(buttons(renderToString(<UnitPage detail={halted} allowed={OPERATOR.actions!} />)).filter((b) => ["Correct input", "Change policy", "Stop this unit"].includes(b)), ["Correct input", "Change policy"]);
    const running: UnitDetail = { ...base, unit_id: "KT-203", unit: state.units["KT-203"]! };
    assert.ok(buttons(renderToString(<UnitPage detail={running} allowed={OPERATOR.actions!} />)).includes("Stop this unit"));
    assert.ok(!buttons(renderToString(<UnitPage detail={running} />)).includes("Stop this unit"), "no grant, no control");
  });

  it("offers Stop only where it applies, and pauses unit and requester controls on a stale view (KT-169)", () => {
    const sections = Object.fromEntries(["report", "spec", "gates", "inspection", "timeline", "transcript", "instructions", "diff", "evidence", "halt_log", "plan", "memory"].map((s) => [s, { status: "not_recorded" }])) as UnitDetail["sections"];
    const detail = (id: string): UnitDetail => ({ schema_version: 1, unit_id: id, run_id: `RUN-${id}`, source: `tracker:jira:${id}`, sections, unit: state.units[id]! });
    const finished = Object.keys(state.units).filter((id) => ["certified", "released"].includes(state.units[id]!.state));
    assert.ok(finished.length > 0, "the sample floor has finished work");
    for (const id of finished) assert.ok(!buttons(renderToString(<UnitPage detail={detail(id)} allowed={OPERATOR.actions!} />)).includes("Stop this unit"), `${id} is ${state.units[id]!.state}: nothing to stop`);

    const disabled = (html: string, label: string): boolean => new RegExp(`<button[^>]*disabled[^>]*>${label}</button>`).test(html);
    const live = renderToString(<UnitPage detail={detail("KT-203")} allowed={OPERATOR.actions!} />);
    assert.ok(!disabled(live, "Stop this unit"));
    const stale = renderToString(<UnitPage detail={detail("KT-203")} allowed={OPERATOR.actions!} paused />);
    assert.ok(disabled(stale, "Stop this unit"));
    assert.match(stale, /The floor is not live/);
    assert.ok(stale.includes(PAUSED_REASON));
    const haltedStale = renderToString(<UnitPage detail={detail("KT-201")} allowed={OPERATOR.actions!} paused />);
    assert.ok(disabled(haltedStale, "Correct input") && disabled(haltedStale, "Change policy"), "recoveries wait too");

    const requester: Me = { id: "req", roles: ["stakeholder"], provider: "local", actions: { stop_unit: true, stop_line: false, recover: false, add_work: false } };
    assert.ok(disabled(renderToString(<RequesterView state={state} me={requester} paused />), "Stop this ticket"));
    assert.ok(!disabled(renderToString(<RequesterView state={state} me={requester} />), "Stop this ticket"));
  });

  it("the stopped-line notice names the control the header shows (KT-169)", () => {
    const stopped = { ...state, line: { stopped: true, by: "priya", at: "2026-09-26T09:00:00Z" } };
    assert.match(renderToString(<FloorView feed={{ kind: "live", view: stopped, receivedAt: Date.now() }} me={OPERATOR} />), /Start the line from the header to resume it/);
  });

  it("reports each result with the action's own verb", () => {
    assert.equal(resultText({ kind: "stop", unit_id: "KT-1" }, "stopped", ["KT-1"]), "Stopped KT-1.");
    assert.equal(resultText({ kind: "stop", scope: "line" }, "stopped", ["A", "B"]), "Stopped the line: 2 units stopped.");
    assert.equal(resultText({ kind: "recover", scope: "line" }, "resumed", ["A"]), "Resumed the line: 1 unit back in progress.");
    assert.equal(resultText({ kind: "recover", unit_id: "A", action: "change_policy" }, "policy_changed_reverified", ["A"]), "Re-verifying under the new policy.");
    assert.equal(resultText({ kind: "intake", title: "x" }, "added", ["DEMO-3"]), "Added DEMO-3. The line picks it up on its next poll.");
  });
});

function shellWith(line: NonNullable<Shell["line"]>): Shell {
  return { project: { name: "demo", default_base: "main", trackers: ["kanban.md"] }, git: null, workflow_digest: null, line } as unknown as Shell;
}
