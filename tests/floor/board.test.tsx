// W6-FLOOR-001 the Floor board: stations, the policy gate and
// the andon lane. docs/design.md §13.7; FR-FLOOR-01.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { boardView, checkAgainLabel, headlineText, spentText, LINE_QUIET_MS, haltText, recoveryLabel, sourceLabel, money, BOARD_STATIONS, type BoardView } from "../../floor-client/src/board.ts";
import { Board, Card } from "../../floor-client/src/components/Board.tsx";
import { FloorView } from "../../floor-client/src/components/App.tsx";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";

describe("board view model", () => {
  let root: string;
  let state: FactoryState;
  let view: BoardView;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-board-"));
    seedSampleFloor(root);
    state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date(), wipLimits: { Building: 4, Testing: 1 } }), ["engineering_lead"], () => ({}));
    view = boardView(state);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("draws the six board stations in flow order with Released left for Signed history", () => {
    assert.deepEqual(view.columns.map((c) => c.station), ["Backlog", "Planned", "Building", "Testing", "Certified", "Releasing"]);
    assert.deepEqual(BOARD_STATIONS, view.columns.map((c) => c.station));
    const cards = view.columns.flatMap((c) => c.cards.map((k) => k.unitId));
    assert.ok(!cards.includes("KT-188"), "a released unit is not on the board");
    assert.equal(view.releasedToday, 1);
  });

  it("puts each unit in its station and shows WIP against the policy limit", () => {
    const at = (s: string): string[] => view.columns.find((c) => c.station === s)!.cards.map((c) => c.unitId).sort();
    assert.deepEqual(at("Planned"), ["KT-207"]);
    // GH-84's builder has finished its turn and its checks run: the factory is testing it (ADR-098).
    assert.deepEqual(at("Building"), ["ENG-38", "KT-203"]);
    assert.deepEqual(at("Testing"), ["GH-84", "KT-199"]);
    assert.deepEqual(at("Certified"), ["GH-80", "KT-196"]);
    const building = view.columns.find((c) => c.station === "Building")!;
    assert.deepEqual([building.active, building.limit, building.full], [2, 4, false]);
    const testing = view.columns.find((c) => c.station === "Testing")!;
    assert.equal(testing.full, true, "2 against a limit of 1 is full");
  });

  it("keeps halted units out of their column and under their station in the andon lane", () => {
    assert.deepEqual(view.andon.Building?.map((c) => c.unitId), ["ENG-36"]);
    assert.deepEqual(view.andon.Testing?.map((c) => c.unitId), ["KT-201"]);
    assert.ok(!view.columns.find((c) => c.station === "Testing")!.cards.some((c) => c.unitId === "KT-201"));
    assert.equal(view.headline.stops, 2);
  });

  it("counts the policy gate's passed and held decisions and names the policy", () => {
    assert.deepEqual(view.gate, { passed: 4, held: 1, policy: "3f9a1c0" });
  });

  it("marks certified units signed and carries each card's agent, checks and cost", () => {
    const card = view.columns.find((c) => c.station === "Certified")!.cards.find((c) => c.unitId === "KT-196")!;
    assert.equal(card.signed, true);
    assert.equal(card.agent, "codex");
    assert.deepEqual(card.checks.map((c) => c.outcome), ["PASS", "PASS", "PASS", "PASS"]);
    assert.equal(card.costUsd, 2.95);
  });

  it("says on the card when its change is merged, and when it was merged without a certificate (KT-261)", () => {
    const base = { unitId: "U9", source: null, title: null, tokens: 0, station: "Certified" as const, agent: null, routing: null, inspector: null, attempts: 1, costUsd: 0, blockedBy: [], prNumber: 18, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [], checks: [], signed: true, certificateId: "cert-U9" };
    const at = "2026-10-02T15:24:10.210Z";
    assert.match(renderToString(<Card card={{ ...base, merged: { by: "aiagentpro", certified: true, factory: false, pr_number: 18, at } }} />), /title="Merged outside the factory by aiagentpro"> merged</);
    assert.match(renderToString(<Card card={{ ...base, merged: { by: null, certified: true, factory: true, at } }} />), /title="Merged by the factory"> merged</);
    assert.match(renderToString(<Card card={{ ...base, merged: { by: "app/github-actions", certified: false, factory: false, at } }} />), /class="seal seal--held"[^>]*>Merged, not certified</);
    assert.doesNotMatch(renderToString(<Card card={base} />), /Merged/);
  });

  it("labels a certified card Signed only when its certificate is signed, and Unsigned otherwise (KT-137)", () => {
    const base = { unitId: "U9", source: null, title: null, tokens: 0, station: "Certified" as const, agent: null, routing: null, inspector: null, attempts: 1, costUsd: 0, blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [], checks: [] };
    const signed = renderToString(<Card card={{ ...base, signed: true, certificateId: "cert-U9" }} />);
    const unsigned = renderToString(<Card card={{ ...base, signed: false, certificateId: "cert-U9" }} />);
    assert.match(signed, />Signed</);
    assert.doesNotMatch(signed, /Unsigned/);
    assert.match(unsigned, />Unsigned</);
    assert.doesNotMatch(unsigned, />Signed</);
    const unsignedState: FactoryState = { ...state, units: Object.fromEntries(Object.entries(state.units).map(([k, u]) => [k, { ...u, signed: false }])) };
    assert.equal(boardView(unsignedState).columns.find((c) => c.station === "Certified")!.cards.every((c) => !c.signed), true);
  });

  it("states the line in one sentence and never implies activity on an empty floor", () => {
    assert.deepEqual(headlineText(view.headline), { lead: "Running on its own.", detail: "2 stops need a person." });
    const h = { quietMs: 0, waiting: 0 };
    assert.deepEqual(headlineText({ ...h, state: "running", stops: 1 }), { lead: "Running on its own.", detail: "1 stop needs a person." });
    assert.deepEqual(headlineText({ ...h, state: "running", stops: 0 }), { lead: "Running on its own.", detail: "" });
    assert.deepEqual(headlineText({ ...h, state: "empty", stops: 0 }).lead, "No work on the line yet.");
  });

  it("never claims the line is running when nothing is in progress or nothing has moved for an hour", () => {
    assert.deepEqual(headlineText({ state: "idle", stops: 0, quietMs: 0, waiting: 2 }), { lead: "Idle.", detail: "2 planned, waiting for the next pass." });
    assert.deepEqual(headlineText({ state: "idle", stops: 1, quietMs: 0, waiting: 0 }), { lead: "Idle.", detail: "Nothing in progress. 1 stop needs a person." });
    assert.deepEqual(headlineText({ state: "quiet", stops: 0, quietMs: 72 * 60_000, waiting: 0 }), { lead: "No change recorded for 1 h 12 min.", detail: "" });
    const quiet = boardView({ ...state, projection: { ...state.projection, age_ms: LINE_QUIET_MS + 1 } });
    assert.equal(quiet.headline.state, "quiet");
    const idle = boardView({ ...state, units: Object.fromEntries(Object.entries(state.units).filter(([, u]) => !["planned", "building", "verifying", "releasing"].includes(u.state))) });
    assert.equal(idle.headline.state, "idle");
  });

  it("shows tokens when the agent reports no price, and never $0.00", () => {
    assert.equal(spentText(2.5, 1000), "$2.50");
    assert.equal(spentText(0, 492_310), "492k tokens, no price recorded");
    assert.equal(spentText(0, 492_310, true), "492k tokens");
    assert.equal(spentText(0, 0), null);
  });

  it("reports people needed as certified changes that needed a person, of all certified", () => {
    assert.deepEqual(view.metrics.peopleNeeded, { needed: 0, of: 4 });
    assert.equal(view.metrics.certifiedTotal, Object.values(state.units).filter((u) => u.certificate_id).length, "the count in all is every certified unit on record (KT-390)");
    assert.equal(money(view.metrics.costPerCertified!), "$2.04");
  });

  it("words HALT codes, recovery actions and sources in plain language", () => {
    assert.equal(haltText({ halt_code: "attempts_exhausted", gate: "unit", loop_count: 3, recovery_actions: ["correct_input"] }), "Failed its checks on every attempt (3 of 3)");
    assert.equal(haltText({ halt_code: "budget_exceeded", gate: null, loop_count: 2, recovery_actions: ["change_policy"] }), "Went over its cost limit");
    assert.equal(haltText({ halt_code: "budget_exceeded", gate: null, loop_count: 0, recovery_actions: ["change_policy"], limit: "Run time: 245 of 240 minutes" }), "Went over a limit: Run time: 245 of 240 minutes", "a limit that stopped it is named with how far it got (KT-512)");
    assert.equal(haltText({ halt_code: "pack.oracle_crashed", gate: null, loop_count: 0, recovery_actions: ["resume"] }), "Stopped: pack.oracle_crashed");
    assert.equal(recoveryLabel("correct_input"), "Correct input");
    assert.equal(recoveryLabel("supersede_revision"), "Supersede revision");
    assert.equal(sourceLabel("tracker:jira:KT-1"), "Jira");
    assert.equal(sourceLabel("tracker:none:1"), "kanban.md");
    assert.equal(sourceLabel("spec:docs/x.md"), "Spec");
  });
});

describe("board rendering (visual fixtures, FR-FLOOR-01)", () => {
  let root: string;
  let html: string;
  let view: BoardView;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-board-html-"));
    seedSampleFloor(root);
    const state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date(), wipLimits: { Building: 4 } }), ["engineering_lead"], () => ({}));
    view = boardView(state);
    html = renderToString(<Board view={view} />);
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("labels every station column and the policy gate for assistive technology", () => {
    for (const s of BOARD_STATIONS) assert.match(html, new RegExp(`aria-label="${s}, \\d+ units"`));
    assert.match(html, /aria-label="Policy gate: 4 certified and 1 held in the last 24 hours. Open the policy."/);
    assert.match(html, /<a href="\/floor\/policy" class="gate"/, "the gate opens the policy it enforces");
    assert.match(html, /role="region" aria-label="Needs a person"/);
  });

  it("gives every check a word as well as a mark and colour", () => {
    const card = renderToString(<Card card={{ unitId: "U1", source: null, title: "Cache the pricing lookup", tokens: 0, station: "Testing", agent: null, routing: null, inspector: null, attempts: 1, costUsd: 0, signed: false, certificateId: null, blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [],
      checks: [{ gate: "a", outcome: "PASS" }, { gate: "b", outcome: "FAIL" }, { gate: "c", outcome: "INCONCLUSIVE" }, { gate: "d", outcome: "NOT_RUN" }] }} />);
    assert.match(card, /<span class="card__title">Cache the pricing lookup<\/span>/, "the card names the ticket, not only its key");
    for (const [gate, word] of [["a", "Passed"], ["b", "Failed"], ["c", "Unclear"], ["d", "Not run"]]) {
      assert.ok(card.includes(`${gate}: ${word}</span>`), `check ${gate} says ${word}`);
    }
  });

  it("says why a unit waiting on the floor was not certified, in words and without naming a gate (KT-185)", () => {
    const base = { unitId: "U3", source: null, title: null, tokens: 0, station: "Testing" as const, agent: "claude-code", routing: null, inspector: null, attempts: 1, costUsd: 0, signed: true, certificateId: "c-3", blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, checks: [] };
    assert.match(renderToString(<Card card={{ ...base, heldReasons: ["criteria_missing"] }} />), /class="card__held">Not certified: no acceptance criteria</);
    assert.match(renderToString(<Card card={{ ...base, heldReasons: ["criterion_test_not_found", "gate_fail"] }} />), /Not certified: a criterion's test was not found \(and 1 more\)/);
    assert.doesNotMatch(renderToString(<Card card={{ ...base, heldReasons: [] }} />), /Not certified/);
  });

  it("shows a blocked card's wait in words", () => {
    const card = renderToString(<Card card={{ unitId: "U2", source: null, title: null, tokens: 0, station: "Planned", agent: null, routing: null, inspector: null, attempts: 0, costUsd: 0, signed: false, certificateId: null, blockedBy: ["U1"], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [], checks: [] }} />);
    assert.match(card, /card--waiting/);
    assert.match(card, /Waits on U1/);
  });

  it("links every card and andon entry to its unit page", () => {
    assert.match(html, /href="\/units\/KT-196"/);
    assert.match(html, /class="andon-card__link" href="\/units\/KT-201"/);
    assert.match(html, /Stopped<\/span>/);
    assert.doesNotMatch(html, /<button/, "a viewer who may not recover gets no button on the card");
    assert.match(html, /class="andon-card__more" href="\/units\/KT-201#recover">Details →/);
    assert.doesNotMatch(html, /Recovery: |class="text-input"/, "no restated recoveries and no forms on the card");
  });

  it("says a change held because its checks could not run is the sandbox's, and offers Check again first, not Correct input (KT-724)", () => {
    const halt = { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["repair_environment" as const, "correct_input" as const, "change_policy" as const], checks_unrun: true as const };
    assert.equal(haltText(halt), "Held: terafactory could not run its checks here, so nothing is shown wrong yet; check it again");
    assert.equal(checkAgainLabel("repair_environment", "not_certified"), "Check again");
    assert.equal(checkAgainLabel("repair_environment", "environment_unavailable"), "Repair environment", "elsewhere the environment is repaired by a person first");
    const held: BoardView = { ...view, andon: { ...view.andon, Testing: view.andon.Testing!.map((c) => ({ ...c, halt })) } };
    const out = renderToString(<Board view={held} allowed={{ stop_unit: true, stop_line: true, recover: true, add_work: true }} />);
    assert.match(out, /could not run its checks here/);
    assert.match(out, /<button[^>]*>Check again<\/button>/);
    assert.doesNotMatch(out, />Correct input</, "the ticket is not what needs correcting");
  });

  it("says a change held only by its compliance documents is built and checked, and offers Check again first (KT-761)", () => {
    const halt = { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["repair_environment" as const, "correct_input" as const, "change_policy" as const], documents_pending: true as const };
    assert.equal(haltText(halt), "Built and checked: waiting for its compliance documents, then check it again");
    const held: BoardView = { ...view, andon: { ...view.andon, Testing: view.andon.Testing!.map((c) => ({ ...c, halt })) } };
    const out = renderToString(<Board view={held} allowed={{ stop_unit: true, stop_line: true, recover: true, add_work: true }} />);
    assert.match(out, /Built and checked: waiting for its compliance documents/);
    assert.match(out, /<button[^>]*>Check again<\/button>/);
    assert.doesNotMatch(out, /Held: review it/, "never worded as a change to review or correct");
  });

  it("says every stop the loop records in words, never as its code", () => {
    for (const code of ["not_certified", "unclassified", "baseline_failing", "input_invalid", "unit_plan_invalid", "checks_unavailable", "merge_conflict_unresolvable", "tracker_error", "git_error"]) {
      assert.doesNotMatch(haltText({ halt_code: code, gate: null, loop_count: 0, recovery_actions: [] }), /Stopped: |_/, code);
    }
  });

  it("shows a stopped unit's agent's own last words on its andon card (KT-176)", () => {
    const withOutput: BoardView = { ...view, andon: { ...view.andon, Testing: view.andon.Testing!.map((c) => ({ ...c, agentOutput: ["Error: not logged in", "Run: codex login"] })) } };
    const out = renderToString(<Board view={withOutput} />);
    assert.match(out, /class="andon-card__output-label">codex said<\/span><pre class="andon-card__output-text">Error: not logged in\nRun: codex login<\/pre>/);
    assert.doesNotMatch(html, /andon-card__output/, "nothing is drawn when there is no output");
  });

  it("renders the loading, reconnecting, denied and empty states", () => {
    assert.match(renderToString(<FloorView feed={null} />), /aria-busy="true"/);
    assert.match(renderToString(<FloorView feed={{ kind: "reconnecting", view: null, receivedAt: null }} />), /Connection lost/);
    assert.match(renderToString(<FloorView feed={{ kind: "denied", detail: "Your roles do not include any run on this floor." }} />), /Your sign-in has no role on this floor/);
    // Each role is told why it sees nothing and what would bring work into view, not denied flatly.
    const me = (roles: Persona[]) => ({ id: "x", roles, provider: "local" as const, actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, export: false } });
    const denied = (roles: Persona[]) => renderToString(<FloorView feed={{ kind: "denied", detail: "" }} me={me(roles)} />);
    assert.match(denied(["stakeholder"]), /Nothing you asked for is on the line yet\.[\s\S]*Tickets you report in the tracker/);
    assert.match(denied(["engineer"]), /No unit is assigned to you yet/);
    assert.match(denied(["reviewer"]), /\/views\/reviewer\?unit=/);
    assert.match(denied(["qa"]), /owns_checks/);
    const both = denied(["stakeholder", "reviewer"]);
    assert.ok(both.includes("Nothing you asked for") && both.includes("No revision is waiting"), "one line per role held");
    assert.doesNotMatch(denied(["engineer"]), /do not include/);
    const empty: FactoryState = { runs: {}, units: {}, frontier: [], wip: {}, throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 }, projection: { last_event_id: null, age_ms: 0 } };
    const out = renderToString(<FloorView feed={{ kind: "live", view: empty, receivedAt: 0 }} />);
    assert.match(out, /No work on the line yet/);
    assert.match(out, /The line is waiting for tickets: assign one to terafactory in the tracker/);
  });
});
