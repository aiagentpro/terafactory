// (FR-FLOOR-02, FR-PROV-01, ADR-051, design.md §13.7): one timeline
// per unit — each attempt's steps, the checks on its commit, the feedback
// the next attempt got, its own diff, the inspector and the certifier — in
// order, from the event log and stored records only; identical when read
// again; diffs and evidence ids only for their readers. Where its time went
//, with the wait to start and the timed phases.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildUnitDetail } from "../../cli/src/floor/unit-detail.ts";
import { stepsOf } from "../../cli/src/floor/timeline.ts";
import { contractValidator, describeContractErrors } from "../../cli/src/schema/contracts.ts";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import { validateEvent } from "../../cli/src/loop/event-log.ts";
import { startPhase } from "../../cli/src/loop/phase-timing.ts";

const git = (cwd: string, ...args: string[]): string => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).stdout.trim();

/** A unit whose first attempt fails test.unit, gets feedback, and whose second passes; an inspector wrote one holdout test; certified. */
function seed(root: string): void {
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const shas: string[] = [];
  for (const body of ["export const add = (a: number, b: number) => a - b;\n", "export const add = (a: number, b: number) => a + b;\n"]) {
    writeFileSync(join(root, "add.ts"), body);
    git(root, "add", "-A");
    git(root, "commit", "-qm", `U1 attempt ${shas.length + 1}`);
    shas.push(git(root, "rev-parse", "HEAD"));
  }
  const runs = join(root, ".terafactory", "runtime", "runs");
  mkdirSync(runs, { recursive: true });
  const runDir = join(runs, "R1");
  const scheduler = { kind: "system" as const, component: "scheduler" };
  const agent = { kind: "harness" as const, component: "codex" };
  const verifier = { kind: "system" as const, component: "verifier" };
  const r = RunRegistry.create(runDir, "none:R1", scheduler, undefined, { runId: "R1" });
  r.transitionUnit("U1", "planned", scheduler);
  r.transitionUnit("U1", "building", scheduler);
  r.recordUnitEvent("U1", "attempt.started", { attempt_no: 1, station: "builder" }, agent);
  r.recordAttempt("U1", { exitCode: 0, terminalState: "completed", cost: { tokensIn: 1000, tokensOut: 100, usd: 0, usdReported: false }, durationMs: 60_000 }, agent);
  r.recordUnitEvent("U1", "gate.finished", { gate_id: "test.unit", outcome: "FAIL", evidence_id: "E1" }, verifier, 1);
  r.recordUnitEvent("U1", "attempt.feedback", { reason: "gates_failed", next_attempt_no: 2, failed: ["test.unit"], text: "test.unit failed: add(1, 2) returned -1" }, scheduler, 1);
  r.recordUnitEvent("U1", "attempt.started", { attempt_no: 2, station: "builder" }, agent);
  r.recordAttempt("U1", { exitCode: 0, terminalState: "completed", cost: { tokensIn: 500, tokensOut: 50, usd: 0, usdReported: false }, durationMs: 30_000 }, agent);
  r.recordUnitEvent("U1", "gate.finished", { gate_id: "test.unit", outcome: "PASS", evidence_id: "E2" }, verifier, 2);
  r.recordUnitEvent("U1", "inspection.finished", { station: "inspector", agent: "claude-code", result: "written", tests: ["AC-1"], drafted_criteria: false, out_of_scope: [] }, { kind: "system", component: "inspection" });
  r.transitionUnit("U1", "verifying", scheduler);
  r.recordUnitEvent("U1", "certify.decided", { verdict: "CERTIFIED", certificate_id: "C1", self_certified: false, signed: true, assurance: "independently inspected by claude-code", reasons: [] }, { kind: "system", component: "certifier" });
  r.recordUnitEvent("U1", "merge.merged", { commit: shas[1]! }, { kind: "system", component: "merge-queue" });
  shas.forEach((sha, i) => {
    const dir = join(runDir, "attempts", "U1", String(i + 1));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "transcript"), i === 0
      ? "[session/new] worktree=/w\n[agent] I will change add.ts\nand run the tests.\n[file-change] add.ts\n[permission] rm -rf build -> decline (not allowed)\n[command] npm test status=completed exit=1\n"
      : "[reasoning] The operator is wrong: it subtracts.\n[file-change] add.ts\n[command] npm test status=completed exit=0\n");
    writeFileSync(join(dir, `provenance-attempt-${i + 1}.json`), JSON.stringify({ station: "builder", execution: { commits: [{ sha }] } }));
  });
  const inspection = join(runDir, "inspection", "U1");
  mkdirSync(inspection, { recursive: true });
  writeFileSync(join(inspection, "transcript"), "[agent] Holdout test:\n```ts\nexpect(add(1, 2)).toBe(3)\n```\n[file-change] holdout/add.test.ts\n");
}

const detailFor = (root: string, roles: Persona[], audited: string[] = []) =>
  buildUnitDetail("U1", { consumerRoot: root, state: projectFactoryState(loadFactoryEvents(root), { now: new Date("2026-09-28T12:00:00Z") }), roles, subject: { own: true }, audit: (c) => audited.push(c) })!;

describe("one timeline per unit (KT-178)", () => {
  it("orders attempts, their checks, the feedback, each attempt's own diff, the inspector and the certifier, with totals", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-timeline-"));
    try {
      seed(root);
      const audited: string[] = [];
      const d = detailFor(root, ["engineering_lead"], audited);
      const check = contractValidator().check("unit-detail.schema.yaml", d);
      assert.ok(check.ok, check.ok ? "" : describeContractErrors(check.errors));
      const t = d.sections.timeline;
      assert.equal(t.status, "available");
      const [a1, a2] = t.attempts!;
      assert.deepEqual(a1!.steps.map((s) => s.kind), ["message", "file_change", "refused", "command"]);
      assert.equal(a1!.steps[0]!.text, "I will change add.ts\nand run the tests.", "a multi-line message stays one step");
      assert.deepEqual(a1!.gates, [{ gate_id: "test.unit", outcome: "FAIL", evidence_id: "E1" }]);
      assert.deepEqual(a1!.feedback, { reason: "gates_failed", failed: ["test.unit"], text: "test.unit failed: add(1, 2) returned -1" });
      assert.deepEqual([a1!.diff?.added, a1!.diff?.removed, a2!.diff?.added, a2!.diff?.removed], [1, 0, 1, 1], "each attempt shows its own change, not the branch's");
      assert.deepEqual(a2!.gates, [{ gate_id: "test.unit", outcome: "PASS", evidence_id: "E2" }]);
      assert.deepEqual([a1!.agent, a1!.station, a1!.cost?.tokens_in], ["codex", "builder", 1000]);
      assert.deepEqual(t.totals, { attempts: 2, duration_ms: 90_000, tokens_in: 1500, tokens_out: 150, usd: 0, usd_reported: false });
      assert.deepEqual([t.inspector?.agent, t.inspector?.tests], ["claude-code", ["AC-1"]]);
      assert.doesNotMatch(JSON.stringify(t.inspector), /toBe\(3\)/, "the inspector's test never reaches the timeline");
      assert.deepEqual([t.certifier?.verdict, t.certifier?.assurance, t.certifier?.reasons], ["CERTIFIED", "independently inspected by claude-code", []]);
      assert.ok(audited.includes("transcript") && audited.includes("evidence_full"), "the reads are audited");

      const page = renderToString(<UnitPage detail={d} initialTab="timeline" />);
      assert.match(page, /2 attempts, 1\.5 min, 1,650 tokens \(the agent reported no price\)/);
      assert.match(page, /Attempt 1: builder, codex, completed, 1 min, 1,100 tokens/);
      assert.match(page, /<button[^>]*timeline__gate--FAIL[^>]*>test\.unit: Failed<\/button>/, "a check opens its evidence record");
      assert.match(page, /Feedback to attempt 2 \(test\.unit\)/);
      assert.match(page, /<a href="#attempt-1-file-add\.ts">add\.ts<\/a>/, "an edit links to the file in that attempt's diff");
      assert.match(page, /Certifier: CERTIFIED<\/strong>, independently inspected by claude-code, signed/);
      assert.ok(page.indexOf("Certifier: CERTIFIED") < page.indexOf("Merged as"), "the merge comes after the verdict, as it happened");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the same again, as after a floor restart", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-timeline-"));
    try {
      seed(root);
      assert.deepEqual(detailFor(root, ["engineering_lead"]).sections.timeline, detailFor(root, ["engineering_lead"]).sections.timeline);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is withheld from every role that cannot read the transcript, and shown when any of a person's roles can (ADR-048, ADR-113)", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-timeline-"));
    try {
      seed(root);
      for (const roles of [["stakeholder"], ["reviewer"], ["qa"], ["executive"], ["auditor"], ["admin", "product_owner"]] as Persona[][]) {
        const audited: string[] = [];
        const t = detailFor(root, roles, audited).sections.timeline;
        assert.deepEqual(t, { status: "withheld" }, roles.join("+"));
      }
      const engineer = buildUnitDetail("U1", { consumerRoot: root, state: projectFactoryState(loadFactoryEvents(root), { now: new Date("2026-09-28T12:00:00Z") }), roles: ["engineer"], subject: { assigned: true }, audit: () => undefined })!;
      assert.equal(engineer.sections.timeline.status, "available", "the assigned engineer reads it");
      assert.equal(detailFor(root, ["admin", "engineer", "engineering_lead", "product_owner"], []).sections.timeline.status, "available", "QA, 2026-10-28: the Product Owner role does not hide it from a lead");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps session bookkeeping out and reads what terafactory decided on each permission", () => {
    assert.deepEqual(stepsOf(["[session/new] x", "[permission] Write a.ts -> selected", "[permission] rm -> cancelled", "[turn/completed] status=completed"]).map((s) => s.kind), ["allowed", "refused"]);
  });
});

let seq = 0;
const at = (minute: number): string => new Date(Date.UTC(2026, 9, 12, 9, minute)).toISOString();
const ev = (minute: number, type: string, payload: Record<string, unknown>, unit: string | null = "U1"): EventEnvelope => ({
  schema_version: 1, event_id: `e-${++seq}`, ts: at(minute), trace_id: "t", run_id: "R1", unit_id: unit, actor: { kind: "system", id: "scheduler" }, type, payload,
} as unknown as EventEnvelope);

/** Taken in at 9:00 after 2 min of drafting; its workspace took 3 min; it started at 9:05, built 4 min, published 1 min, certified in 30 s. */
function phasedLog(withPhases: boolean): EventEnvelope[] {
  return [
    ev(0, "run.created", { source_key: "tracker:kanban:U1", policy_digest: null }, null),
    ev(0, "intake.received", { source_key: "tracker:kanban:U1", delivery_id: "d1", title: "One" }, null),
    ...(withPhases ? [ev(0, "unit.phase_timed", { phase: "criteria", duration_ms: 120_000 })] : []),
    ev(1, "unit.state_changed", { from: "queued", to: "planned" }),
    ev(1, "unit.state_changed", { from: "planned", to: "building" }),
    ...(withPhases ? [ev(4, "unit.phase_timed", { phase: "workspace", duration_ms: 180_000 })] : []),
    ev(5, "attempt.started", { attempt_no: 1, station: "builder" }),
    { ...ev(9, "attempt.finished", { exit_code: 0, terminal_state: "completed", duration_ms: 240_000 }), attempt_no: 1 } as EventEnvelope,
    ...(withPhases ? [ev(10, "unit.phase_timed", { phase: "publish", duration_ms: 60_000 })] : []),
    ev(10, "unit.state_changed", { from: "building", to: "verifying" }),
    ...(withPhases ? [ev(11, "unit.phase_timed", { phase: "certify", duration_ms: 30_000 })] : []),
    ev(11, "certify.decided", { verdict: "CERTIFIED", certificate_id: "C1", self_certified: true, signed: false, reasons: [] }),
  ];
}

function stagesFor(runEvents: EventEnvelope[]) {
  const root = mkdtempSync(join(tmpdir(), "tera-stages-"));
  try {
    const d = buildUnitDetail("U1", { consumerRoot: root, state: projectFactoryState(runEvents, { now: new Date(at(30)) }), roles: ["engineering_lead"], subject: { own: true }, audit: () => undefined, runEvents })!;
    const check = contractValidator().check("unit-detail.schema.yaml", d);
    assert.ok(check.ok, check.ok ? "" : describeContractErrors(check.errors));
    return { d, stages: d.sections.timeline.stages! };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("where a ticket's time goes (KT-459)", () => {
  it("adds the wait to start and each timed phase, summed over the unit's unit.phase_timed events, and shows them in the order a ticket goes", () => {
    const log = phasedLog(true);
    for (const e of log.filter((x) => x.type === "unit.phase_timed")) validateEvent(e);
    const { d, stages } = stagesFor([...log, ev(12, "unit.phase_timed", { phase: "publish", duration_ms: 15_000 })]);
    assert.equal(stages.waiting_ms, 300_000, "from intake at 9:00 to the first attempt at 9:05");
    assert.deepEqual(stages.phases, { criteria_ms: 120_000, workspace_ms: 180_000, publish_ms: 75_000, certify_ms: 30_000 }, "a phase timed twice is summed");
    const page = renderToString(<UnitPage detail={d} initialTab="timeline" />);
    const order = ["Drafting criteria", "Waiting to start", "Preparing the workspace (while waiting)", "Agent sessions", "Publishing", "Certification"].map((label) => page.indexOf(`>${label}<`));
    assert.ok(order.every((i) => i >= 0), `every row is shown: ${order.join(",")}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, "in the order a ticket goes through them");
    assert.match(page, />Waiting to start<\/th><td>5 min</);
  });

  it("reads an older log without them as before: the same stages, only the wait added", () => {
    const { stages } = stagesFor(phasedLog(false));
    assert.deepEqual(stages, { total_ms: 360_000, agent_ms: 240_000, waiting_for_inspector_ms: 0, checks: [], waiting_ms: 300_000 }, "no phases, and every KT-251 stage as it was");
  });

  it("refuses a phase it does not know, a negative duration and a missing one", () => {
    const base = ev(0, "unit.phase_timed", {});
    for (const payload of [{ phase: "coffee", duration_ms: 1 }, { phase: "publish", duration_ms: -1 }, { phase: "publish" }]) assert.throws(() => validateEvent({ ...base, payload }), /unit\.phase_timed payload/);
  });

  it("shows what the certified session installed in its sandbox on the unit page, proposed for the toolchain (KT-481)", () => {
    const installed = ev(12, "unit.packages_installed", { packages: ["jq", "postgresql-client"] });
    validateEvent(installed);
    for (const packages of [[], ["evil; rm -rf /"], ["jq", "jq"]]) assert.throws(() => validateEvent({ ...installed, payload: { packages } }), /unit\.packages_installed payload/, JSON.stringify(packages));
    const { d } = stagesFor([...phasedLog(true), installed]);
    assert.deepEqual(d.sections.timeline.milestones, [{ at: at(12), kind: "packages_installed", text: "jq, postgresql-client" }]);
    assert.match(renderToString(<UnitPage detail={d} initialTab="timeline" />), /Installed in its sandbox, proposed for the toolchain: jq, postgresql-client/);
  });

  it("shows an agent set aside at its account's limit, and who took its work, on the unit page (QA 2026-10-15)", () => {
    const limited = ev(12, "agent.limited", { agent: "codex", station: "inspector", until: "2026-10-15T23:13:51.505Z", handed_to: "opencode" });
    validateEvent(limited);
    const { d } = stagesFor([...phasedLog(true), limited]);
    assert.deepEqual(d.sections.timeline.milestones, [{ at: at(12), kind: "agent_limited", text: "codex at the inspector hit its account's limit until 2026-10-15T23:13:51.505Z; opencode took the work" }]);
    assert.match(renderToString(<UnitPage detail={d} initialTab="timeline" />), /Agent set aside: codex at the inspector/);
  });

  it("records a phase once on a monotonic clock, however many ways out call it", () => {
    const recorded: unknown[] = [];
    const registry = { runTraceId: "t", recordUnitEvent: (...args: unknown[]) => void recorded.push(args) } as unknown as Parameters<typeof startPhase>[0];
    let now = 1_000.4;
    const done = startPhase(registry, "U1", "workspace", { kind: "system", component: "scheduler" }, () => now);
    now = 2_500.9;
    done();
    done();
    assert.deepEqual(recorded, [["U1", "unit.phase_timed", { phase: "workspace", duration_ms: 1_501 }, { kind: "system", component: "scheduler" }]]);
  });
});
