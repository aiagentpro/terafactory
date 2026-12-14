// the team view. Per requester and team, tickets built, first-pass
// rate, cost per certified change and halts by class (AC1); test-integrity
// findings that recur across tickets, with those tickets (AC2); and only
// the manager and operator may read it, refused server-side (AC3).
// FR-FLOOR-01, W6/W7; design.md §13.7.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { intake } from "../../cli/src/services/intake.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { buildTeamView, integrityFindings, type TeamView } from "../../cli/src/floor/team.ts";
import { PERSONAS } from "../../cli/src/floor/authz.ts";
import { TeamBody } from "../../floor-client/src/components/TeamPage.tsx";
import type { MemberRow } from "../../cli/src/floor/auth.ts";
import type { IntegrityFinding } from "../../cli/src/loop/test-integrity.ts";
import type { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { draft, newStore } from "../evidence/helpers.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const S = { kind: "system" as const, component: "scheduler" };
const C = { kind: "system" as const, component: "certifier" };
const AGENT = { kind: "harness" as const, component: "codex" };

const MEMBERS: MemberRow[] = [
  { id: "ana", roles: ["stakeholder"], aliases: ["ana@example.test"], teams: ["payments"] },
  { id: "ben", roles: ["stakeholder"], teams: ["growth"] },
  { id: "mgr", roles: ["executive"] },
  { id: "lead", roles: ["admin", "engineering_lead"] },
  ...PERSONAS.filter((p) => p !== "executive" && p !== "engineering_lead" && p !== "delivery_lead").map((p) => ({ id: `only-${p}`, roles: [p] })),
];

/** One ticket: intake with its requester, its attempts and cost, then certified, held or halted. */
function ticket(root: string, key: string, requester: string, o: { attempts: number; usd: number; certified?: boolean; halt?: string }): void {
  const { registry: r } = intake({ consumerRoot: root, sourceKey: `tracker:jira:${key}`, title: key, relationship: { requester, assignees: [] } });
  r.transitionUnit(key, "planned", S);
  r.transitionUnit(key, "building", S);
  for (let i = 0; i < o.attempts; i++) r.recordAttempt(key, { exitCode: 0, terminalState: "turn_complete", cost: { tokensIn: 1, tokensOut: 1, usd: o.usd / o.attempts } }, AGENT);
  if (o.halt) return r.recordHalt(key, { code: o.halt, loopCount: o.attempts, recovery: ["resume"] }, S);
  r.transitionUnit(key, "verifying", S);
  r.recordUnitEvent(key, "certify.decided", { verdict: o.certified ? "CERTIFIED" : "NOT_CERTIFIED", certificate_id: o.certified ? `cert-${key}` : null, self_certified: false }, C);
  if (o.certified) r.transitionUnit(key, "certified", C);
}

function integrity(store: EvidenceStore, unit: string, findings: IntegrityFinding[]): void {
  store.write(draft({ unit_id: unit, run_id: `run-${unit}`, gate_id: "test.integrity", outcome: findings.length > 0 ? "FAIL" : "PASS", summary: { findings } }));
}

function seed(root: string): void {
  // Ana (by her tracker alias and her id): two built, one first time; one stopped by the agent, one by the platform.
  ticket(root, "PAY-1", "ana@example.test", { attempts: 1, usd: 2, certified: true });
  ticket(root, "PAY-2", "Ana", { attempts: 3, usd: 6, certified: true });
  ticket(root, "PAY-3", "ana", { attempts: 2, usd: 1, halt: "attempts_exhausted" });
  ticket(root, "PAY-4", "ana", { attempts: 1, usd: 1, halt: "agent_limit" });
  // Ben: one held, one built first time.
  ticket(root, "GRO-1", "ben", { attempts: 2, usd: 3 });
  ticket(root, "GRO-2", "ben", { attempts: 1, usd: 5, certified: true });
  const store = newStore(root);
  // Skipped tests on two tickets recur; a deleted test file on one does not, nor do tests removed with their code.
  integrity(store, "PAY-2", [{ kind: "test_skipped", file: "tests/pay.test.ts", count: 1 }, { kind: "test_file_deleted", file: "tests/old.test.ts" }]);
  integrity(store, "GRO-1", [{ kind: "test_skipped", file: "tests/gro.test.ts", count: 2 }, { kind: "removed_with_code", file: "src/a/a.test.ts", with: "src/a/" }]);
  integrity(store, "GRO-2", [{ kind: "removed_with_code", file: "src/b/b.test.ts", with: "src/b/" }]);
  integrity(store, "PAY-1", [{ kind: "removed_with_code", file: "src/c/c.test.ts", with: "src/c/" }]);
}

describe("team view", () => {
  let root: string;
  let view: TeamView;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-team-"));
    seed(root);
    const events = loadFactoryEvents(root);
    view = buildTeamView({ state: projectFactoryState(events, { now: new Date() }), events, members: MEMBERS, findings: integrityFindings(root) });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("shows each requester's built, first-pass rate, cost and halts by class (AC1)", () => {
    const ana = view.requesters.find((r) => r.requester === "ana")!;
    assert.deepEqual({ ...ana }, { requester: "ana", teams: ["payments"], tickets: 4, built: 2, first_pass_rate: 0.5, cost_per_certified_change_usd: 4, halts: { agent: 1, platform: 1 }, delivered: 0, certified_delivered: 0, lead_time_hours: null, certified_per_week: null, touches: 0, touches_per_certified_change: null, delivered_units: [] });
    const ben = view.requesters.find((r) => r.requester === "ben")!;
    assert.deepEqual({ ...ben }, { requester: "ben", teams: ["growth"], tickets: 2, built: 1, first_pass_rate: 1, cost_per_certified_change_usd: 5, halts: { agent: 0, platform: 0 }, delivered: 0, certified_delivered: 0, lead_time_hours: null, certified_per_week: null, touches: 0, touches_per_certified_change: null, delivered_units: [] });
    assert.equal(view.requesters.length, 2, "one requester however the tracker spelled them");
  });

  it("groups requesters by the teams membership declares", () => {
    assert.deepEqual(view.teams.map((t) => [t.team, t.requesters, t.tickets, t.built]), [["growth", ["ben"], 2, 1], ["payments", ["ana"], 4, 2]]);
  });

  it("lists recurring test-integrity findings with their tickets, and not tests removed with their code (AC2)", () => {
    assert.deepEqual(view.findings, [{
      kind: "test_skipped",
      tickets: [{ unit_id: "GRO-1", requester: "ben", files: ["tests/gro.test.ts"] }, { unit_id: "PAY-2", requester: "ana", files: ["tests/pay.test.ts"] }],
    }]);
  });

  it("renders the requesters and the findings' tickets", () => {
    const html = renderToString(<TeamBody view={view} />);
    for (const text of ["ana (payments)", "ben (growth)", "50%", "Tests skipped, 2 tickets", "/units/GRO-1", "/units/PAY-2"]) assert.ok(html.includes(text), `page shows ${text}`);
  });
});

describe("team view authorization (AC3)", () => {
  let root: string;
  let floor: TestFloor;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-team-floor-"));
    seed(root);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: MEMBERS } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  for (const user of ["mgr", "lead"]) {
    it(`serves ${user} the team view and offers it in the sidebar`, async () => {
      await floor.signIn(user);
      const r = await floor.call("/api/views/team");
      assert.equal(r.status, 200);
      assert.deepEqual((JSON.parse(r.body) as TeamView).requesters.map((x) => [x.requester, x.built]), [["ana", 2], ["ben", 1]]);
      assert.equal((JSON.parse((await floor.call("/api/me")).body) as { views: { team: boolean } }).views.team, true);
    });
  }

  it("reads over a week or a month, and refuses another window", async () => {
    await floor.signIn("mgr");
    const week = await floor.call("/api/views/team?days=7");
    assert.equal(week.status, 200);
    assert.equal((JSON.parse(week.body) as TeamView).window_days, 7);
    assert.equal((await floor.call("/api/views/team?days=3")).status, 400);
  });

  for (const user of ["ana", ...PERSONAS.filter((p) => p !== "executive" && p !== "engineering_lead" && p !== "delivery_lead").map((p) => `only-${p}`)]) {
    it(`refuses ${user} server-side, with no number in the reply`, async () => {
      await floor.signIn(user);
      const r = await floor.call("/api/views/team");
      assert.equal(r.status, 403);
      assert.equal((JSON.parse(r.body) as { failure_mode: string }).failure_mode, "authz.denied");
      assert.ok(!r.body.includes("PAY-") && !r.body.includes("first_pass"), "nothing of the view leaves");
      assert.equal((JSON.parse((await floor.call("/api/me")).body) as { views: { team: boolean } }).views.team, false);
    });
  }
});

describe("team productivity (KT-266)", () => {
  // Hand-checkable: fixed times, two requesters, two agents.
  const NOW = new Date("2026-10-30T12:00:00Z");
  const at = (iso: string) => iso;
  const unit = (id: string, run: string, agent: string, created: string, attempts: number) => [id, { run_id: run, state: "certified", station: "Certified", agent, created_at: created, attempts: Array.from({ length: attempts }, (_, i) => ({ attempt_no: i + 1 })), cost: { tokens_in: 0, tokens_out: 0, usd: 1 } }] as const;
  const state = {
    units: Object.fromEntries([
      unit("A-1", "r1", "codex", "2026-10-28T08:00:00Z", 1),
      unit("A-2", "r2", "claude-code", "2026-10-28T08:00:00Z", 2),
      unit("B-1", "r3", "codex", "2026-10-29T08:00:00Z", 1),
      unit("OLD-1", "r4", "codex", "2026-09-01T08:00:00Z", 1),
    ]),
    runs: { r1: { requester: "ana" }, r2: { requester: "ana" }, r3: { requester: "ben" }, r4: { requester: "ben" } },
  } as never;
  const ev = (unit_id: string, type: string, ts: string, payload: Record<string, unknown>) => ({ unit_id, type, ts: at(ts), payload, run_id: "r", actor: { kind: "system", id: "x" } }) as never;
  const events = [
    ev("A-1", "certify.decided", "2026-10-28T10:00:00Z", { verdict: "CERTIFIED" }),
    ev("A-1", "merge.merged", "2026-10-28T10:00:00Z", { commit: "a1" }),
    ev("A-2", "certify.decided", "2026-10-28T12:00:00Z", { verdict: "CERTIFIED" }),
    ev("A-2", "operator_action", "2026-10-28T11:00:00Z", { action: "recover", target: "A-2", outcome: "resumed" }),
    ev("A-2", "operator_action", "2026-10-28T09:00:00Z", { action: "intake", target: "A-2", outcome: "taken" }),
    ev("A-2", "unit.merged", "2026-10-28T14:00:00Z", { merged_by: "ana", certified: true, verdict: "CERTIFIED", merge_commit: "a2" }),
    ev("B-1", "unit.merged", "2026-10-29T09:00:00Z", { merged_by: "app/github-actions", certified: false, verdict: null, merge_commit: "b1" }),
    ev("OLD-1", "merge.merged", "2026-09-01T09:00:00Z", { commit: "o1" }),
  ];
  const view = buildTeamView({ state, events, members: MEMBERS, findings: [], now: NOW, days: 7 });

  it("counts delivered changes, lead time, certified per week and person steps per certified change, per requester, agent and line (AC1, AC2)", () => {
    const ana = view.requesters.find((r) => r.requester === "ana")!;
    // A-1 merged by the factory in 2 h; A-2 merged by Ana by hand in 6 h after one recovery: two steps, two certified.
    assert.deepEqual([ana.delivered, ana.certified_delivered, ana.lead_time_hours, ana.touches, ana.touches_per_certified_change, ana.delivered_units], [2, 2, { median: 2, p90: 6 }, 2, 1, ["A-1", "A-2"]]);
    assert.equal(ana.certified_per_week, 2, "two certified in a 7-day window");
    const ben = view.requesters.find((r) => r.requester === "ben")!;
    // B-1 merged by CI without a certificate: delivered, not certified, and automation is not a person's step. OLD-1 is outside the window.
    assert.deepEqual([ben.tickets, ben.delivered, ben.certified_delivered, ben.touches, ben.touches_per_certified_change], [1, 1, 0, 0, null]);
    assert.deepEqual(view.agents.map((a) => [a.agent, a.delivered, a.certified_delivered]), [["claude-code", 1, 1], ["codex", 2, 1]]);
    assert.deepEqual([view.line.tickets, view.line.delivered, view.line.certified_delivered, view.line.touches, view.window_days], [3, 3, 2, 2, 7]);
  });

  it("renders the line's numbers and the agents (AC3)", () => {
    const html = renderToString(<TeamBody view={view} />);
    for (const text of ["Certified per week", "2.0", "Person steps per certified change", "Agents: the same standard, whichever agent builds", "1 not certified"]) assert.ok(html.includes(text), `page shows ${text}`);
  });
});
