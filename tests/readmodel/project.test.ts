// W5-EVT-002 read model. docs/design.md §8.4; FR-EVENT-02.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { projectFactoryState, RECENT_CERTIFICATES } from "../../cli/src/readmodel/project.ts";
import { boardView } from "../../floor-client/src/board.ts";
import { loadFactoryEvents, orderedRunIds } from "../../cli/src/readmodel/load.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readStatus, formatStatus } from "../../cli/src/cli/status.ts";
import { contractValidator, describeContractErrors } from "../../cli/src/schema/contracts.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures", "contracts", "events");
const NOW = new Date("2026-09-25T12:30:00Z");

function fixture(name: string): EventEnvelope[] {
  return readFileSync(join(FIXTURES, name), "utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as EventEnvelope);
}

function assertValid(state: FactoryState): void {
  const check = contractValidator().check("factory-state.schema.yaml", state);
  assert.equal(check.ok, true, check.ok ? "" : describeContractErrors(check.errors));
}

let seq = 0;
function ev(type: string, payload: Record<string, unknown>, over: Partial<EventEnvelope> = {}): EventEnvelope {
  seq++;
  return {
    schema_version: 1, event_id: `E${String(seq).padStart(4, "0")}`, ts: "2026-09-25T12:00:00Z", trace_id: "t", run_id: "R1",
    unit_id: null, attempt_no: null, actor: { kind: "system", id: "scheduler" }, type, payload, prev_hash: null, content_hash: null, ...over,
  };
}
const moved = (unit: string, from: string, to: string, ts = "2026-09-25T12:00:00Z"): EventEnvelope => ev("unit.state_changed", { from, to }, { unit_id: unit, ts });
const attempt = (unit: string, agent: string, usd: number, ts = "2026-09-25T12:00:00Z"): EventEnvelope =>
  ev("attempt.finished", { exit_code: 0, terminal_state: "turn_complete", cost: { tokens_in: 100, tokens_out: 50, usd }, duration_ms: 2500 }, { unit_id: unit, ts, actor: { kind: "harness", id: agent } });
const inspection = (unit: string, agent: string, ts = "2026-09-25T12:08:00Z"): EventEnvelope =>
  ev("inspection.finished", { station: "inspector", agent, result: "written", drafted_criteria: false }, { unit_id: unit, ts, actor: { kind: "system", id: "loop" } });
const certified = (unit: string, ts = "2026-09-25T12:10:00Z"): EventEnvelope =>
  ev("certify.decided", { verdict: "CERTIFIED", certificate_id: `C-${unit}`, self_certified: false }, { unit_id: unit, ts, actor: { kind: "system", id: "certifier" } });
/** A certification as the loop records it: the decision, then the state change it causes. */
const certifiedUnit = (unit: string, ts = "2026-09-25T12:10:00Z"): EventEnvelope[] => [certified(unit, ts), moved(unit, "verifying", "certified", ts)];

describe("read model: a ticket sent again after it was given back (KT-209, KT-510)", () => {
  const SRC = { source_key: "tracker:jira:KT-9" };
  const run = (id: string, ts: string): EventEnvelope[] => [
    ev("run.created", SRC, { run_id: id, ts }),
    ev("intake.received", { source_key: SRC.source_key, title: "Nine" }, { run_id: id, ts }),
  ];
  const at = (e: EventEnvelope, runId: string, ts: string): EventEnvelope => ({ ...e, run_id: runId, ts });

  it("starts the unit fresh on the second run: its run, state, attempts and certificate are the new run's, and the ended run's late events do not touch it", () => {
    const events = [
      ...run("R-old", "2026-09-25T10:00:00Z"),
      at(moved("KT-9", "queued", "building"), "R-old", "2026-09-25T10:01:00Z"),
      at(attempt("KT-9", "claude", 1), "R-old", "2026-09-25T10:02:00Z"),
      at(certified("KT-9", "2026-09-25T10:03:00Z"), "R-old", "2026-09-25T10:03:00Z"),
      at(moved("KT-9", "building", "halted"), "R-old", "2026-09-25T10:04:00Z"),
      at(moved("KT-9", "halted", "superseded"), "R-old", "2026-09-25T10:05:00Z"),
      ...run("R-new", "2026-09-25T11:00:00Z"),
      at(moved("KT-9", "queued", "planned"), "R-new", "2026-09-25T11:01:00Z"),
      at(ev("notify.sent", { notification: "halt" }, { unit_id: "KT-9" }), "R-old", "2026-09-25T11:02:00Z"),
    ];
    const unit = projectFactoryState(events, { now: NOW }).units["KT-9"]!;
    assert.equal(unit.run_id, "R-new");
    assert.equal(unit.state, "planned");
    assert.equal(unit.attempts?.length ?? 0, 0, "the earlier run's attempts are not this run's");
    assert.equal(unit.certificate_id ?? null, null);
  });

  it("keeps one unit when the same run delivers its ticket again", () => {
    const events = [...run("R-a", "2026-09-25T10:00:00Z"), at(moved("KT-9", "queued", "building"), "R-a", "2026-09-25T10:01:00Z"), at(ev("intake.received", { source_key: SRC.source_key, title: "Nine" }), "R-a", "2026-09-25T10:02:00Z")];
    const unit = projectFactoryState(events, { now: NOW }).units["KT-9"]!;
    assert.equal(unit.run_id, "R-a");
    assert.equal(unit.state, "building");
  });
});

describe("read model: frozen replay fixtures (FR-EVENT-02)", () => {
  it("folds replay-basic into a contract-valid state with its gate, certificate and terminal run", () => {
    const state = projectFactoryState(fixture("replay-basic.jsonl"), { now: NOW });
    assertValid(state);
    const unit = state.units["KT-101"]!;
    assert.equal(unit.state, "building");
    // Its attempt finished and its gate ran: the factory is testing it, though the state is still building (ADR-098).
    assert.equal(unit.station, "Testing");
    assert.deepEqual(unit.gates, { "security.sast": { outcome: "PASS", evidence_id: "01J9EVID0001" } });
    assert.equal(unit.certificate_id, "01J9CERT0001");
    assert.equal(unit.agent, "codex");
    // Each attempt keeps its own spend and the gates run on its commit (D2).
    assert.deepEqual(unit.attempts, [{
      attempt_no: 1, terminal_state: "turn_complete", ended_at: "2026-09-25T10:05:00Z", duration_ms: 42000,
      cost: { tokens_in: 1200, tokens_out: 400, usd: 0.03 }, gates: { "security.sast": { outcome: "PASS", evidence_id: "01J9EVID0001" } },
    }]);
    const run = state.runs["01J9RUN00001"]!;
    assert.equal(run.status, "terminal");
    assert.equal(run.ended_at, "2026-09-25T10:09:00Z");
    assert.equal(run.policy_digest, null, "a run whose policy was never recorded says so; nothing is invented");
    assert.deepEqual(run.budget, { tokens_used: 1600, usd_used: 0.03, wall_clock_seconds: 42 });
    assert.equal(state.projection.last_event_id, "01J9E0000007");
    assert.equal(state.projection.age_ms, NOW.getTime() - Date.parse("2026-09-25T10:09:00Z"));
    assert.equal(state.autonomy!.last_operator_action_at, "2026-09-25T10:08:00.000Z");
  });

  it("keeps a halted unit under its station with the HALT code, gate, loop count and recovery for the andon lane", () => {
    const state = projectFactoryState(fixture("replay-halt-and-rollback.jsonl"), { now: NOW });
    assertValid(state);
    const unit = state.units["KT-103"]!;
    assert.equal(unit.state, "halted");
    assert.equal(unit.station, "Backlog");
    assert.equal(unit.halted_from, "queued");
    assert.deepEqual(unit.halt, { halt_code: "attempts_exhausted", gate: null, loop_count: 3, recovery_actions: ["correct_input", "change_policy"], at: "2026-09-25T11:00:00Z" });
    assert.deepEqual(state.runs, {}, "a run with no run.created event is not summarized from guesses");
  });

  it("is byte-identical across repeated folds of the same events, policy and clock", () => {
    for (const name of ["replay-basic.jsonl", "replay-halt-and-rollback.jsonl"]) {
      const a = JSON.stringify(projectFactoryState(fixture(name), { now: NOW, wipLimits: { Building: 3 } }));
      const b = JSON.stringify(projectFactoryState(fixture(name), { now: NOW, wipLimits: { Building: 3 } }));
      assert.equal(a, b);
    }
  });
});

describe("read model: floor projections", () => {
  it("counts WIP per station against the policy limit, leaving halted units out of active", () => {
    const events = [ev("run.created", { source_key: "none:1" }), moved("U1", "queued", "building"), moved("U2", "queued", "building"), moved("U3", "queued", "building"), moved("U3", "building", "halted")];
    const state = projectFactoryState(events, { now: NOW, wipLimits: { Building: 4 } });
    assertValid(state);
    assert.deepEqual(state.wip.Building, { active: 2, limit: 4 });
    assert.deepEqual(state.wip.Testing, { active: 0, limit: null });
    assert.deepEqual(Object.keys(state.wip), ["Backlog", "Planned", "Building", "Testing", "Certified", "Releasing", "Released"]);
    assert.equal(state.units.U3!.station, "Building");
    assert.equal(state.units.U3!.halted_from, "building");
  });

  it("clears the andon details once a halted unit is recovered", () => {
    const events = [moved("U1", "queued", "building"), ev("unit.halted", { halt_code: "timeout", gate: null, loop_count: 1, recovery_actions: ["resume"] }, { unit_id: "U1" }), moved("U1", "halted", "building")];
    const unit = projectFactoryState(events, { now: NOW }).units.U1!;
    assert.equal(unit.state, "building");
    assert.equal(unit.halt, undefined);
    assert.equal(unit.halted_from, undefined);
  });

  it("computes throughput, first-pass and cost per certified change per agent", () => {
    const events = [
      moved("U1", "queued", "building", "2026-09-25T11:00:00Z"), attempt("U1", "codex", 2, "2026-09-25T11:05:00Z"), ...certifiedUnit("U1"),
      moved("U2", "queued", "building", "2026-09-25T11:00:00Z"), attempt("U2", "codex", 1, "2026-09-25T11:05:00Z"), attempt("U2", "codex", 3, "2026-09-25T11:20:00Z"), ...certifiedUnit("U2"),
      moved("U3", "queued", "building", "2026-09-25T11:00:00Z"), attempt("U3", "kimi-code", 0.5, "2026-09-25T11:05:00Z"),
      moved("U4", "queued", "building", "2026-09-23T11:00:00Z"), attempt("U4", "kimi-code", 1, "2026-09-23T11:05:00Z"), ...certifiedUnit("U4", "2026-09-23T12:00:00Z"),
      // Run before an agent was chosen: the none session builds nothing and is no agent's record.
      moved("U5", "queued", "building", "2026-09-25T11:00:00Z"), attempt("U5", "none", 0, "2026-09-25T11:05:00Z"),
      // Inspection is work on the line too: an agent that has only inspected has its record.
      inspection("U1", "opencode"), inspection("U2", "opencode"), inspection("U4", "codex"),
    ];
    const state = projectFactoryState(events, { now: NOW });
    assertValid(state);
    assert.equal(state.throughput.certified_per_day, 2, "only certifications in the 24 hours before now count");
    assert.equal(state.throughput.certified_total, 3, "the count in all anchors the day's (KT-390)");
    assert.equal(state.throughput.cost_per_certified_change_usd, 2.333333, "rounded to a millionth of a dollar so every surface prints the same number");
    assert.deepEqual(state.agents, {
      codex: { units_working: 0, certified: 2, first_pass_certified: 1, cost_per_certified_change_usd: 3, inspected: 1 },
      "kimi-code": { units_working: 1, certified: 1, first_pass_certified: 1, cost_per_certified_change_usd: 1, inspected: 0 },
      opencode: { units_working: 0, certified: 0, first_pass_certified: 0, cost_per_certified_change_usd: 0, inspected: 2 },
    });
  });

  it("never takes a planning unit for a build: no inspector, no inspected count, no station's place, no card on the line (KT-736)", () => {
    const events = [
      moved("PLAN-AB12CD34EF", "queued", "building", "2026-09-25T11:00:00Z"), attempt("PLAN-AB12CD34EF", "claude", 0.2, "2026-09-25T11:01:00Z"),
      // Recorded before when the inspector still ran on a plan.
      inspection("PLAN-AB12CD34EF", "codex"),
      moved("U1", "queued", "building", "2026-09-25T11:00:00Z"), inspection("U1", "codex"),
    ];
    const state = projectFactoryState(events, { now: NOW, wipLimits: { Building: 2 } });
    assertValid(state);
    assert.equal(state.units["PLAN-AB12CD34EF"]!.inspector, undefined, "no inspector on the plan");
    assert.equal(state.agents?.["codex"]?.inspected, 1, "only the real ticket counts as inspected");
    assert.equal(state.wip["Building"]!.active, 1, "the plan holds no building slot");
    const building = boardView(state).columns.find((c) => c.station === "Building")!;
    assert.deepEqual(building.cards.map((c) => c.unitId), ["U1"], "the plan panel shows the plan; the line shows builds");
    const halted = projectFactoryState([...events, moved("PLAN-AB12CD34EF", "building", "halted", "2026-09-25T11:30:00Z")], { now: NOW });
    assert.ok(Object.values(boardView(halted).andon).flat().some((c) => c.unitId === "PLAN-AB12CD34EF"), "a stopped plan still needs a person");
  });

  it("counts certified units nobody touched separately from the ones an operator acted on", () => {
    const events = [certified("U1"), certified("U2"), ev("operator_action", { action: "recover", target: "U2", outcome: "resumed" }, { unit_id: "U2", ts: "2026-09-25T12:05:00Z", actor: { kind: "operator", id: "local:priya" } })];
    const a = projectFactoryState(events, { now: NOW }).autonomy!;
    assert.deepEqual(a, { last_operator_action_at: "2026-09-25T12:05:00.000Z", operator_actions_today: 1, certified_today: 2, certified_unattended_today: 1, held_today: 0 });
  });

  it("counts units held at the gate in the window", () => {
    const events = [certified("U1"), ev("certify.decided", { verdict: "NOT_CERTIFIED", certificate_id: null, self_certified: false }, { unit_id: "U2", ts: "2026-09-25T12:10:00Z" }), ev("certify.decided", { verdict: "FAILED", certificate_id: null, self_certified: false }, { unit_id: "U3", ts: "2026-09-22T12:10:00Z" })];
    assert.equal(projectFactoryState(events, { now: NOW }).autonomy!.held_today, 1);
  });

  it("keeps why a waiting unit was not certified, as reason kinds only, until it is certified (KT-185)", () => {
    const held = ev("certify.decided", { verdict: "NOT_CERTIFIED", certificate_id: "C-U1", self_certified: true, reasons: [{ kind: "criteria_missing" }, { kind: "gate_fail", gate_id: "command.lint" }, { kind: "gate_fail", gate_id: "command.test_unit" }] }, { unit_id: "U1", ts: "2026-09-25T12:10:00Z" });
    const waiting = projectFactoryState([moved("U1", "planned", "verifying"), held], { now: NOW });
    assertValid(waiting);
    assert.deepEqual(waiting.units["U1"]!.held_reasons, ["criteria_missing", "gate_fail"], "kinds, once each; no gate names");
    const later = projectFactoryState([moved("U1", "planned", "verifying"), held, certified("U1", "2026-09-25T12:20:00Z")], { now: NOW });
    assert.equal(later.units["U1"]!.held_reasons, undefined, "certified: nothing held");
  });

  it("orders the merge queue by rank and drops merged units", () => {
    const events = [
      ev("merge.queued", { rank: 2 }, { unit_id: "U2" }), ev("merge.queued", { rank: 1 }, { unit_id: "U1" }), ev("merge.queued", { rank: 3 }, { unit_id: "U3" }),
      ev("merge.rebased", { base: "aaaaaaa", head: "bbbbbbb" }, { unit_id: "U2" }), ev("merge.merged", { commit: "ccccccc", pr_number: 41 }, { unit_id: "U1" }),
    ];
    const state = projectFactoryState(events, { now: NOW });
    assertValid(state);
    assert.deepEqual(state.merge_queue, [{ unit_id: "U2", rank: 2, state: "rebased" }, { unit_id: "U3", rank: 3, state: "queued" }]);
    assert.deepEqual(state.units.U1!.pr, { number: 41 });
    assert.deepEqual(state.units.U2!.revision, { commit: "bbbbbbb", base: "aaaaaaa" });
  });

  it("drops a gate result only when its own evidence is invalidated", () => {
    const events = [
      ev("gate.finished", { gate_id: "tests", outcome: "PASS", evidence_id: "EV1" }, { unit_id: "U1" }),
      ev("gate.invalidated", { gate_id: "tests", evidence_id: "EV0", reason: "base_changed" }, { unit_id: "U1" }),
    ];
    assert.deepEqual(projectFactoryState(events, { now: NOW }).units.U1!.gates, { tests: { outcome: "PASS", evidence_id: "EV1" } });
    events.push(ev("gate.invalidated", { gate_id: "tests", evidence_id: "EV1", reason: "base_changed" }, { unit_id: "U1" }));
    assert.deepEqual(projectFactoryState(events, { now: NOW }).units.U1!.gates, {});
  });

  it("keeps the signed-history strip newest first and bounded", () => {
    const events = Array.from({ length: RECENT_CERTIFICATES + 3 }, (_, i) => certified(`U${i}`, `2026-09-25T12:${String(i).padStart(2, "0")}:00Z`));
    const recent = projectFactoryState(events, { now: NOW }).recent_certificates!;
    assert.equal(recent.length, RECENT_CERTIFICATES);
    assert.equal(recent[0]!.unit_id, `U${RECENT_CERTIFICATES + 2}`);
  });

  it("a sensitive read is not the floor's latest change, so a page re-reading on change cannot feed itself (KT-204)", () => {
    const change = moved("U1", "planned", "building", "2026-09-25T12:00:00Z");
    const read = ev("operator.sensitive_read", { view: "/api/units/U1", field_class: "transcript", roles: ["admin", "engineering_lead"], target: "unit:U1" }, { unit_id: "U1", ts: "2026-09-25T12:00:05Z", actor: { kind: "operator", id: "op" } });
    const before = projectFactoryState([change], { now: NOW }).projection;
    const after = projectFactoryState([change, read, { ...read, event_id: "READ-2", ts: "2026-09-25T12:00:08Z" }], { now: NOW }).projection;
    assert.deepEqual(after, before);
  });

  it("projects an empty floor that still satisfies the contract", () => {
    const state = projectFactoryState([], { now: NOW });
    assertValid(state);
    assert.deepEqual(state.projection, { last_event_id: null, age_ms: 0 });
    assert.deepEqual(state.frontier, []);
  });
});

describe("read model: loading and the status surface", () => {
  it("loads runs in factory-index order and status reports the same projection", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-readmodel-"));
    const runs = join(root, ".terafactory", "runtime", "runs");
    mkdirSync(runs, { recursive: true });
    const writer = { kind: "system" as const, component: "intake" };
    for (const [run, unit] of [["RUN-B", "UB"], ["RUN-A", "UA"]] as const) {
      const registry = RunRegistry.create(join(runs, run), `none:${run}`, writer, undefined, { runId: run });
      registry.transitionUnit(unit, "planned", writer);
      registry.transitionUnit(unit, "building", writer);
    }

    assert.deepEqual(orderedRunIds(root), ["RUN-B", "RUN-A"], "index order, not directory order");
    const direct = projectFactoryState(loadFactoryEvents(root), { now: NOW });
    const status = readStatus(root, NOW);
    assert.equal(JSON.stringify(status.floor), JSON.stringify(direct));
    assert.match(formatStatus(status), /Floor: 2 units/);
    assert.match(formatStatus(status), /Building\s+2/);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("read model: a ticket taken in is Planned (PRD §8.3, KT-155)", () => {
  it("creates a queued unit keyed by the ticket as soon as it is taken in, and not for a spec", () => {
    const at = "2026-09-25T10:00:00Z";
    const events = [
      ev("run.created", { source_key: "tracker:kanban:DEMO-3", policy_digest: null }, { run_id: "R3", ts: at }),
      ev("intake.received", { source_key: "tracker:kanban:DEMO-3", title: "Show sync status" }, { run_id: "R3", ts: at }),
      ev("run.created", { source_key: "spec:docs/specs/billing.md", policy_digest: null }, { run_id: "R4", ts: at }),
      ev("intake.received", { source_key: "spec:docs/specs/billing.md" }, { run_id: "R4", ts: at }),
    ];
    const s = projectFactoryState(events, { now: NOW });
    assert.deepEqual(Object.keys(s.units), ["DEMO-3"]);
    assert.equal(s.units["DEMO-3"]!.state, "queued");
    assert.equal(s.units["DEMO-3"]!.station, "Planned", "taken in by the factory: Planned, not the tracker's Backlog");
    const columns = boardView(s).columns;
    assert.deepEqual(columns.find((c) => c.station === "Planned")!.cards.map((c) => c.unitId), ["DEMO-3"], "dropped on Planned, shown in Planned");
    assert.deepEqual(columns.find((c) => c.station === "Backlog")!.cards, [], "Backlog holds only the tracker's waiting tickets");
    assert.equal(s.runs["R3"]!.title, "Show sync status");
  });
});

describe("read model: the agent at work (KT-152)", () => {
  it("shows the agent and its running attempt from attempt.started, and clears the running attempt when it finishes", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-readmodel-"));
    const runs = join(root, ".terafactory", "runtime", "runs");
    mkdirSync(runs, { recursive: true });
    const scheduler = { kind: "system" as const, component: "scheduler" };
    const agent = { kind: "harness" as const, component: "claude-code" };
    const registry = RunRegistry.create(join(runs, "RUN-L"), "none:RUN-L", scheduler, undefined, { runId: "RUN-L" });
    registry.transitionUnit("UL", "planned", scheduler);
    registry.transitionUnit("UL", "building", scheduler);
    registry.recordUnitEvent("UL", "attempt.started", { attempt_no: 1 }, agent);
    const during = projectFactoryState(loadFactoryEvents(root), { now: NOW }).units["UL"]!;
    assert.deepEqual([during.agent, during.current_attempt, during.attempts?.length], ["claude-code", 1, 0]);
    registry.recordAttempt("UL", { exitCode: 0, terminalState: "completed" }, agent);
    const after = projectFactoryState(loadFactoryEvents(root), { now: NOW });
    assert.deepEqual([after.units["UL"]!.current_attempt, after.units["UL"]!.attempts?.length], [undefined, 1]);
    assert.equal(contractValidator().check("factory-state.schema.yaml", after).ok, true);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("read model: a unit back in building waits to start until its agent does (KT-233)", () => {
  const act = (unit: string, text: string) => ev("harness.activity", { kind: "message", text }, { unit_id: unit, actor: { kind: "harness", id: "claude-code" } });
  it("a resumed unit waits to start, without the attempt before's activity, until its agent starts (AC1, AC2)", () => {
    const events = [moved("U", "planned", "building"), ev("attempt.started", { attempt_no: 1 }, { unit_id: "U", actor: { kind: "harness", id: "claude-code" } }), act("U", "I'll start by reading"), attempt("U", "claude-code", 2.7), ev("unit.halted", { halt_code: "baseline_failing", gate: "python-checks", loop_count: 1, recovery_actions: ["change_policy"] }, { unit_id: "U" }), moved("U", "halted", "building")];
    const resumed = projectFactoryState(events, { now: NOW });
    assert.deepEqual([resumed.units["U"]!.state, resumed.units["U"]!.awaiting_start, resumed.units["U"]!.activity], ["building", true, undefined]);
    assertValid(resumed);
    const card = boardView(resumed).columns.find((c) => c.station === "Building")!.cards[0]!;
    assert.deepEqual([card.queued, card.activity], [true, null], "the card says why it has not started, not yesterday's line");
    const started = projectFactoryState([...events, ev("attempt.started", { attempt_no: 2 }, { unit_id: "U", actor: { kind: "harness", id: "claude-code" } }), act("U", "Reading the halt")], { now: NOW });
    assert.deepEqual([started.units["U"]!.awaiting_start, started.units["U"]!.activity?.text], [undefined, "Reading the halt"]);
  });
  it("a unit waiting on its checks or CI after its attempt is not waiting to start (AC3)", () => {
    const base = [moved("V", "planned", "building"), ev("attempt.started", { attempt_no: 1 }, { unit_id: "V", actor: { kind: "harness", id: "codex" } }), attempt("V", "codex", 1)];
    assert.equal(projectFactoryState(base, { now: NOW }).units["V"]!.awaiting_start, undefined);
    // Resumed after a halt, a unit the loop re-checks before its agent starts is at work once the check runs.
    const rechecked = [...base, ev("unit.halted", { halt_code: "baseline_failing", gate: "unit", loop_count: 1, recovery_actions: ["resume"] }, { unit_id: "V" }), moved("V", "halted", "building"), ev("gate.finished", { gate_id: "command.unit", outcome: "PASS", evidence_id: "ev" }, { unit_id: "V" })];
    assert.equal(projectFactoryState(rechecked, { now: NOW }).units["V"]!.awaiting_start, undefined);
  });
});

describe("read model: a unit resumed by its sign-off is being certified, not built (KT-493)", () => {
  const held = [
    moved("S", "planned", "building"), attempt("S", "claude-code", 0.3), moved("S", "building", "verifying"),
    ev("certify.decided", { verdict: "NOT_CERTIFIED", certificate_id: "C1", self_certified: true, signed: true, reasons: [{ kind: "control_not_proven", control_id: "soc2.cc8.1.approved" }] }, { unit_id: "S" }),
    moved("S", "verifying", "halted"), ev("unit.halted", { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["correct_input"] }, { unit_id: "S" }),
    moved("S", "halted", "building"),
  ];
  const sign = (outcome: string) => ev("operator_action", { action: "sign_control", target: "S:change_approval", outcome }, { unit_id: "S", actor: { kind: "operator", id: "approver" } });
  it("shows under Testing as certifying, without the hold's seal or reason, until it is decided again", () => {
    const resumed = projectFactoryState([...held, sign("change_approval signed as change_approver for 7b0d76171165; resumed")], { now: NOW });
    const u = resumed.units["S"]!;
    assert.deepEqual([u.state, u.station, u.certifying_signed, u.held_reasons], ["building", "Testing", true, undefined]);
    assertValid(resumed);
    const card = boardView(resumed).columns.find((c) => c.station === "Testing")!.cards[0]!;
    assert.deepEqual([card.certifyingSigned, card.signed, card.queued, card.heldReasons], [true, false, false, []]);
    const decided = projectFactoryState([...held, sign("x; resumed"), moved("S", "building", "verifying"), ...certifiedUnit("S")], { now: NOW }).units["S"]!;
    assert.deepEqual([decided.state, decided.certifying_signed], ["certified", undefined]);
  });
  it("a recheck that fails hands it back to its agent, building again", () => {
    const rebuilt = projectFactoryState([...held, sign("x; resumed"), ev("attempt.started", { attempt_no: 2 }, { unit_id: "S", actor: { kind: "harness", id: "claude-code" } })], { now: NOW }).units["S"]!;
    assert.deepEqual([rebuilt.station, rebuilt.certifying_signed], ["Building", undefined]);
  });
  it("a sign-off that still waits for another leaves it held", () => {
    const waiting = projectFactoryState([...held.slice(0, -1), sign("still waits for other_rule")], { now: NOW }).units["S"]!;
    assert.deepEqual([waiting.state, waiting.certifying_signed], ["halted", undefined]);
  });
});

describe("read model: each attempt on its own (docs/improvements-plan.md D2)", () => {
  it("keeps each attempt's cost and the gates run on its commit, while the unit keeps totals and latest results", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-readmodel-"));
    const runs = join(root, ".terafactory", "runtime", "runs");
    mkdirSync(runs, { recursive: true });
    const scheduler = { kind: "system" as const, component: "scheduler" };
    const agent = { kind: "harness" as const, component: "codex" };
    const verifier = { kind: "system" as const, component: "verifier" };
    const registry = RunRegistry.create(join(runs, "RUN-A"), "none:RUN-A", scheduler, undefined, { runId: "RUN-A" });
    registry.transitionUnit("UA", "planned", scheduler);
    registry.transitionUnit("UA", "building", scheduler);
    registry.recordAttempt("UA", { exitCode: 0, terminalState: "completed", cost: { tokensIn: 100, tokensOut: 10, usd: 0.5 } }, agent);
    registry.recordUnitEvent("UA", "gate.finished", { gate_id: "test.unit", outcome: "FAIL", evidence_id: "E1" }, verifier, 1);
    registry.recordAttempt("UA", { exitCode: 0, terminalState: "completed", cost: { tokensIn: 200, tokensOut: 20, usd: 0.25 } }, agent);
    registry.recordUnitEvent("UA", "gate.finished", { gate_id: "test.unit", outcome: "PASS", evidence_id: "E2" }, verifier, 2);
    const state = projectFactoryState(loadFactoryEvents(root), { now: NOW });
    const unit = state.units["UA"]!;
    assert.deepEqual(unit.attempts!.map((a) => [a.attempt_no, a.cost, a.gates]), [
      [1, { tokens_in: 100, tokens_out: 10, usd: 0.5 }, { "test.unit": { outcome: "FAIL", evidence_id: "E1" } }],
      [2, { tokens_in: 200, tokens_out: 20, usd: 0.25 }, { "test.unit": { outcome: "PASS", evidence_id: "E2" } }],
    ]);
    assert.deepEqual([unit.cost, unit.gates], [{ tokens_in: 300, tokens_out: 30, usd: 0.75 }, { "test.unit": { outcome: "PASS", evidence_id: "E2" } }]);
    assert.equal(contractValidator().check("factory-state.schema.yaml", state).ok, true);
    rmSync(root, { recursive: true, force: true });
  });
});
