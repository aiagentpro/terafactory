// (FR-ROUTE-01/02): the Agents view. After a
// real harness: auto pass, the floor serves one report — telemetry per agent
// and kind of work, the cell routing prefers, cost by day with the day auto
// began, and every routing decision with its inputs — whose numbers are
// byte-identical to `terafactory telemetry --json` for the same window; the
// card carries the unit's one-line routing reason; with a fixed harness or no
// telemetry everything reads Not recorded yet.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildAgentsView, type AgentsView } from "../../cli/src/floor/agents.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import { runTelemetryCommand } from "../../cli/src/cli/telemetry.ts";
import { boardView } from "../../floor-client/src/board.ts";
import { Card } from "../../floor-client/src/components/Board.tsx";
import { AgentsBody } from "../../floor-client/src/components/AgentsPage.tsx";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { startFloor } from "./helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const FAKE_ACP = resolve(import.meta.dirname, "../harness/fake-acp-agent.mjs");
const POLICY = { window_days: 30, ticket_classes: [{ name: "docs", labels: ["docs"], files: [] }], candidates: ["codex" as const, "claude-code" as const], min_samples: 3, min_pass_rate: 0.8, explore: true };

async function capture(fn: () => Promise<number>): Promise<string> {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
  try {
    assert.equal(await fn(), 0);
    return out.join("");
  } finally {
    process.stdout.write = write;
  }
}

describe("the Agents view (KT-124)", () => {
  it("serves telemetry, routing and decisions after a harness: auto pass, identical to the telemetry export", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] Build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: auto") + "routing:\n  candidates: [codex, claude-code]\n  ticket_classes:\n    - { name: docs, labels: [docs] }\n");
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", `agent:\n  commands:\n    codex: ${process.execPath} ${FAKE_CODEX}\n    claude-code: ${process.execPath} ${FAKE_ACP}\ntracker:\n`));
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["commit", "-q", "-m", "setup"], { cwd: f.root });
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });

      // (4) The card says why its agent was chosen.
      const state = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() });
      const board = boardView(state);
      const card = [...board.columns.flatMap((c) => c.cards), ...Object.values(board.andon).flat()].find((c) => c.unitId === "CERT-1")!;
      // No agent has a record yet, so routing explores.
      assert.equal(card.routing, "codex: exploring default, taking turns until each agent has a record there (codex needs 3 more units)");
      assert.match(renderToString(<Card card={card} />), /codex: exploring default/);

      // (1)(2)(3) through the real server, as a viewer who sees the run.
      const now = new Date(Date.now() + 1000);
      const floor = await startFloor(f.root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }] } }, {
        now: () => now, context: { project: { name: "t", defaultBranch: "main", trackers: ["kanban.md"] }, workflowDigest: () => null, policy: async () => ({ digest: "", document: {} }), routing: async () => ({ auto: true, policy: POLICY }) },
      });
      let body: string;
      try {
        await floor.signIn("op");
        const r = await floor.call("/api/views/agents");
        assert.equal(r.status, 200);
        body = r.body;
      } finally {
        await floor.close();
      }
      const view = JSON.parse(body) as AgentsView;
      assert.equal(view.routing.on, true);
      assert.ok(view.routing.since, "the day routing began, from the first routing.decided");
      assert.deepEqual(view.kinds, ["docs", "default"]);
      // codex just worked a default unit without certifying it, so routing now prefers the untried agent there; docs has no record yet.
      assert.deepEqual(view.routing.preferred, { docs: "codex", default: "claude-code" });
      assert.deepEqual(view.routing.samples_needed, { docs: { codex: 3, "claude-code": 3 }, default: { codex: 2, "claude-code": 3 } }, "each candidate's units still needed, per kind of work");
      assert.equal(view.decisions.length, 1);
      assert.equal(view.decisions[0]!.ticket, "CERT-1");
      assert.deepEqual(view.decisions[0]!.candidates, ["codex", "claude-code"]);
      assert.equal(view.overall[0]?.agent, "codex");

      // (8) Byte-identical to the export for the same window.
      const exported = JSON.parse(await capture(() => runTelemetryCommand(["--json", "--days", "30", "--until", view.window.until], f.root))) as { window: unknown; statistics: unknown; daily: unknown };
      assert.equal(JSON.stringify(exported.statistics), JSON.stringify(view.statistics));
      assert.equal(JSON.stringify(exported.daily), JSON.stringify(view.daily));
      assert.deepEqual(exported.window, view.window);

      // What the page renders is what the report says.
      const html = renderToString(<AgentsBody state={state} view={view} />);
      assert.match(html, /Latest routing decision[\s\S]*CERT-1[\s\S]*codex: exploring default[\s\S]*Rule: until each candidate has worked enough of default, they take turns/);
      assert.match(html, /codex \(chosen\)/);
      assert.match(html, /<span class="agents__needed">Needs 2 more units<\/span>/, "the samples each candidate still needs (KT-214)");
    } finally {
      f.cleanup();
    }
  });

  it("outlines the cell routing prefers, leads with certified work and its cost, counts inspector catches, and lists earlier decisions (KT-304)", () => {
    const stat = (agent: "codex" | "claude-code", ticket_class: string, cost: number) => ({ ticket_class, agent, candidate: agent, sample_size: 4, platform_halts: 0, certified: 4, pass_rate: 1, first_pass_rate: 0.75, mean_attempts: 1.25, cost_per_certified_usd: cost, usd_source: "reported" as const, recency_days: 1, median_minutes_to_certified: 12 });
    const decision = (ticket: string, ts: string) => ({
      ticket, class: "docs", candidates: ["codex", "claude-code"] as ["codex", "claude-code"], choice: "claude-code" as const, tie_broken_by_policy_order: false,
      scores: { codex: { pass_rate: 1, mean_attempts: 1.25, cost_per_certified_usd: 3, recency_days: 1, score: 999700 }, "claude-code": { pass_rate: 1, mean_attempts: 1.25, cost_per_certified_usd: 1.2, recency_days: 1, score: 999880 } },
      telemetry_window: { since: "2026-08-28T00:00:00.000Z", until: "2026-09-27T00:00:00.000Z" }, unit_id: ticket, run_id: `RUN-${ticket}`, ts, reason: "claude-code: cheapest that reliably certifies docs ($1.20 per change, 100% certified)",
    });
    const statistics = [stat("claude-code", "docs", 1.2), stat("codex", "docs", 3)];
    const overall = [stat("claude-code", "all", 1.2), stat("codex", "all", 3)];
    const view: AgentsView = {
      limited: [{ agent: "codex", until: "2026-09-27T14:32:00.000Z", station: "builder" }], inspections: [{ agent: "codex", inspected: 3, written: 2, caught: 1, undecided: 1, builder_attempts: 2, cost_usd: 1.5 }, { agent: "opencode", inspected: 1, written: 1, caught: 0, undecided: 0, builder_attempts: 0, cost_usd: null }],
      window: { since: "2026-08-28T00:00:00.000Z", until: "2026-09-27T00:00:00.000Z" },
      statistics, overall, by_agent: { overall, statistics },
      daily: [{ day: "2026-09-20", certified: 2, cost_per_certified_usd: 3, usd_source: "reported" as const }, { day: "2026-09-25", certified: 2, cost_per_certified_usd: 1.2, usd_source: "reported" as const }],
      kinds: ["docs", "default"], routing: { on: true, since: "2026-09-25T09:00:00.000Z", preferred: { docs: "claude-code", default: "codex" }, samples_needed: {}, min_samples: 3 },
      decisions: [decision("KT-2", "2026-09-26T09:00:00.000Z"), decision("KT-1", "2026-09-25T09:00:00.000Z")],
    };
    const state = { throughput: { cost_per_certified_change_usd: 2.1 }, agents: { "claude-code": { units_working: 2 }, codex: { units_working: 0 } } } as unknown as Parameters<typeof AgentsBody>[0]["state"];
    const html = renderToString(<AgentsBody state={state} view={view} />);
    // Work in flight is a live count, shown only when there is some, as the rail shows it; an idle agent is not "0 working".
    assert.match(html, /<strong>claude-code<\/strong><span class="muted">2 working<\/span>/);
    assert.doesNotMatch(html, /0 working/);
    assert.match(html, /At their usage limit: codex until .*Their tickets go to the next ready agent policy names \(factory\.fallback\)/, "an agent at its limit, and when it is free (KT-262 AC5)");
    // Certified work leads, then its cost and time; the first-attempt rate is secondary.
    assert.match(html, /agents__cell agents__cell--routed"><span class="agents__routed">Routed here<\/span><strong>Certified 4 of 4<\/strong><span class="muted">\$1\.20 per certified change<\/span><span class="muted">12 min median per certified change<\/span><span class="muted">First attempt: 75%<\/span>/);
    assert.doesNotMatch(html, /first pass/);
    // Inspection is work too, and a catch is the system working: counted per agent; an agent that only inspected has its row.
    assert.match(html, /<strong>codex<\/strong>[\s\S]*?<strong>3 inspected<\/strong><span>Caught 1 before merge<\/span><span class="muted">2 with written proofs<\/span><span class="muted">Proofs undecided on 1 unit<\/span><span class="muted">Cost the builder 2 attempts<\/span><span class="muted">\$1\.50 inspecting<\/span>/);
    assert.match(html, /<strong>opencode<\/strong>[\s\S]*?Not recorded yet[\s\S]*?<strong>1 inspected<\/strong><span class="muted">1 with written proofs<\/span>/);
    // Routing sends default work to codex (policy order, no record anywhere): that empty cell is outlined too, and says it has no record.
    assert.equal((html.match(/Routed here/g) ?? []).length, 2);
    assert.match(html, /agents__cell agents__cell--empty agents__cell--routed"><span class="agents__routed">Routed here<\/span>Not recorded yet/);
    assert.match(html, /<svg class="agents__chart"[\s\S]*harness: auto on from 2026-09-25/);
    assert.match(html, /<line class="agents__auto"/);
    assert.match(html, /Latest routing decision[\s\S]*KT-2[\s\S]*Earlier decisions[\s\S]*KT-1/);
  });

  it("shows one row per agent with its models beneath, rates nothing under min_samples, and outlines the agent whose pair routing prefers (KT-304, KT-229)", () => {
    const pairStat = (candidate: string, sample_size: number, certified: number, cost: number | null, usd_source: "reported" | null = "reported") => ({ ticket_class: "docs", agent: "claude-code" as const, candidate, sample_size, platform_halts: 0, certified, pass_rate: certified / sample_size, first_pass_rate: 0, mean_attempts: 1.5, cost_per_certified_usd: cost, usd_source, recency_days: 1, median_minutes_to_certified: certified > 0 ? 75 : null });
    const statistics = [pairStat("claude-code", 1, 0, null), pairStat("claude-code@opus", 1, 1, 4), pairStat("claude-code@sonnet:medium", 1, 1, 1)];
    const agentStat = pairStat("claude-code", 3, 2, 2.5, null);
    const view: AgentsView = {
      limited: [], inspections: [],
      window: { since: "2026-08-28T00:00:00.000Z", until: "2026-09-27T00:00:00.000Z" },
      statistics, overall: statistics.map((s) => ({ ...s, ticket_class: "all" })), by_agent: { overall: [{ ...agentStat, ticket_class: "all" }], statistics: [agentStat] },
      daily: [], kinds: ["docs"], routing: { on: true, since: null, preferred: { docs: "claude-code@sonnet:medium" }, samples_needed: { docs: { "claude-code@opus": 2, "claude-code@sonnet:medium": 2 } }, min_samples: 5 },
      decisions: [{
        ticket: "KT-3", class: "docs", candidates: ["claude-code@opus", "claude-code@sonnet:medium"], choice: "claude-code", candidate: "claude-code@sonnet:medium", tie_broken_by_policy_order: false,
        scores: { "claude-code@opus": { pass_rate: 1, mean_attempts: 1.25, cost_per_certified_usd: 4, recency_days: 1, score: 999600 }, "claude-code@sonnet:medium": { pass_rate: 1, mean_attempts: 1.25, cost_per_certified_usd: 1, recency_days: 1, score: 999900 } },
        telemetry_window: { since: "2026-08-28T00:00:00.000Z", until: "2026-09-27T00:00:00.000Z" }, unit_id: "KT-3", run_id: "RUN-3", ts: "2026-09-26T09:00:00.000Z", reason: "claude-code@sonnet:medium: cheapest that reliably certifies docs ($1.00 per change, 100% certified)",
      }],
    };
    const state = { throughput: { cost_per_certified_change_usd: 0 }, agents: {} } as unknown as Parameters<typeof AgentsBody>[0]["state"];
    const html = renderToString(<AgentsBody state={state} view={view} />);
    assert.equal((html.match(/<tr><th scope="row">/g) ?? []).length, 1, "one row for the agent, whatever model it ran");
    assert.match(html, /<ul class="agents__models"><li><span class="mono">model not recorded<\/span><span class="muted"> certified 0 of 1<\/span><\/li><li><span class="mono">opus<\/span>[\s\S]*<span class="mono">sonnet:medium<\/span><span class="muted"> certified 1 of 1<\/span>/);
    assert.match(html, /agents__cell--routed"><span class="agents__routed">Routed here<\/span><span class="agents__needed">Needs 4 more units<\/span><strong>Certified 2 of 3<\/strong><span class="muted" title="Set factory\.rate_card[^"]*">Cost not reported: set a rate card<\/span><span class="muted">1 h 15 min median per certified change<\/span><\/span>/);
    assert.doesNotMatch(html, /First attempt/);
    assert.doesNotMatch(html, /Too few tickets to rate/, "not repeated in every cell");
    assert.equal((html.match(/Too few tickets for a first-attempt rate yet \(it shows from 5\)/g) ?? []).length, 1, "said once, under the agent");
    assert.match(html, /<th scope="col">Built, all work \(docs\)<\/th>/, "one kind: its column is the all-work column, not a second copy");
    assert.equal((html.match(/Certified 2 of 3/g) ?? []).length, 1);
    assert.match(html, /KT-3[\s\S]*claude-code@sonnet:medium<\/span>[\s\S]*claude-code@sonnet:medium \(chosen\)/);
  });

  it("counts a unit an inspector's proofs sent back as its catch, once per unit, and only on runs the viewer may see (KT-304)", () => {
    const root = fixtureRepo(PROJECT);
    try {
      const ev = (run_id: string, unit_id: string, type: string, payload: Record<string, unknown>, ts: string) => ({ schema_version: 1, event_id: `${run_id}-${ts}`, run_id, unit_id, type, ts, payload }) as unknown as EventEnvelope;
      const events = [
        ev("R1", "A", "inspection.finished", { station: "inspector", agent: "codex", result: "written", drafted_criteria: false }, "2026-09-20T10:00:00.000Z"),
        ev("R1", "A", "gate.finished", { gate_id: "holdout.acceptance", outcome: "FAIL", evidence_id: "e1" }, "2026-09-20T10:05:00.000Z"),
        ev("R1", "A", "gate.finished", { gate_id: "holdout.acceptance", outcome: "FAIL", evidence_id: "e2" }, "2026-09-20T10:15:00.000Z"),
        ev("R1", "B", "inspection.finished", { station: "inspector", agent: "codex", result: "written", drafted_criteria: false }, "2026-09-20T11:00:00.000Z"),
        ev("R1", "B", "gate.finished", { gate_id: "holdout.acceptance", outcome: "PASS", evidence_id: "e3" }, "2026-09-20T11:05:00.000Z"),
        ev("R2", "C", "inspection.finished", { station: "inspector", agent: "codex", result: "written", drafted_criteria: false }, "2026-09-20T12:00:00.000Z"),
        ev("R2", "C", "gate.finished", { gate_id: "holdout.rule", outcome: "FAIL", evidence_id: "e4" }, "2026-09-20T12:05:00.000Z"),
        // A planning unit inspected before is no inspection.
        ev("R2", "PLAN-AB12CD34EF", "inspection.finished", { station: "inspector", agent: "codex", result: "written", drafted_criteria: false }, "2026-09-20T13:00:00.000Z"),
      ];
      // A stakeholder sees only their own runs (an engineer sees every active unit of their projects, ADR-078).
      const view = (subjectOf: (run: string) => { own?: boolean }) => buildAgentsView({ consumerRoot: root.root, events, roles: ["stakeholder"], subjectOf, now: new Date("2026-09-27T00:00:00Z"), windowDays: 30, auto: false, policy: POLICY });
      assert.deepEqual(view(() => ({ own: true })).inspections, [{ agent: "codex", inspected: 3, written: 3, caught: 2, undecided: 0, builder_attempts: 0, cost_usd: null }]);
      assert.deepEqual(view((run) => ({ own: run === "R1" })).inspections, [{ agent: "codex", inspected: 2, written: 2, caught: 1, undecided: 0, builder_attempts: 0, cost_usd: null }], "a run the viewer may not see counts nothing");
    } finally {
      root.cleanup();
    }
  });

  it("counts what an inspector's proofs cost the line: units they left undecided, builder attempts they caused, and the dollars, unknown while any is (QA 2026-10-16)", () => {
    const root = fixtureRepo(PROJECT);
    try {
      const ev = (run_id: string, unit_id: string, type: string, payload: Record<string, unknown>, ts: string) => ({ schema_version: 1, event_id: `${run_id}-${unit_id}-${ts}`, run_id, unit_id, type, ts, payload }) as unknown as EventEnvelope;
      const inspected = (unit: string, agent: string, cost: Record<string, unknown>, ts: string) => ev("R1", unit, "inspection.finished", { station: "inspector", agent, result: "written", drafted_criteria: false, cost }, ts);
      const events = [
        inspected("A", "codex", { tokens_in: 100, tokens_out: 50, usd: 0.4, usd_source: "rate_card" }, "2026-09-20T10:00:00.000Z"),
        ev("R1", "A", "gate.finished", { gate_id: "holdout.acceptance", outcome: "INCONCLUSIVE", evidence_id: "e1" }, "2026-09-20T10:05:00.000Z"),
        ev("R1", "A", "attempt.feedback", { reason: "gates_failed", next_attempt_no: 2, cause: "inspector", text: "x" }, "2026-09-20T10:06:00.000Z"),
        // Its last outcome decides: a unit whose proofs later decided is not left undecided.
        inspected("B", "codex", { tokens_in: 10, tokens_out: 5, usd: 0.1, usd_source: "reported" }, "2026-09-20T11:00:00.000Z"),
        ev("R1", "B", "gate.finished", { gate_id: "holdout.acceptance", outcome: "NOT_RUN", evidence_id: "e2" }, "2026-09-20T11:05:00.000Z"),
        ev("R1", "B", "gate.finished", { gate_id: "holdout.acceptance", outcome: "PASS", evidence_id: "e3" }, "2026-09-20T11:15:00.000Z"),
        ev("R1", "B", "attempt.feedback", { reason: "gates_failed", next_attempt_no: 2, cause: "change", text: "x" }, "2026-09-20T11:16:00.000Z"),
        inspected("C", "opencode", { tokens_in: 10, tokens_out: 5, usd: 0 }, "2026-09-20T12:00:00.000Z"),
      ];
      const view = buildAgentsView({ consumerRoot: root.root, events, roles: ["stakeholder"], subjectOf: () => ({ own: true }), now: new Date("2026-09-27T00:00:00Z"), windowDays: 30, auto: false, policy: POLICY });
      assert.deepEqual(view.inspections, [
        { agent: "codex", inspected: 2, written: 2, caught: 0, undecided: 1, builder_attempts: 1, cost_usd: 0.5 },
        { agent: "opencode", inspected: 1, written: 1, caught: 0, undecided: 0, builder_attempts: 0, cost_usd: null },
      ], "a builder's own miss is not the inspector's; dollars an agent never reported are not $0");
    } finally {
      root.cleanup();
    }
  });

  it("reads Not recorded yet with a fixed harness and no telemetry, on the view and the card", async () => {
    const root = fixtureRepo(PROJECT);
    try {
      const view = buildAgentsView({ consumerRoot: root.root, events: [], roles: ["admin", "engineering_lead"], subjectOf: () => ({}), now: new Date("2026-09-27T00:00:00Z"), windowDays: 30, auto: false, policy: POLICY });
      assert.deepEqual([view.routing, view.decisions, view.statistics, view.daily], [{ on: false, since: null, preferred: {}, samples_needed: {}, min_samples: 3 }, [], [], []]);
      const state = { throughput: { cost_per_certified_change_usd: 0 }, agents: {} } as unknown as Parameters<typeof AgentsBody>[0]["state"];
      const html = renderToString(<AgentsBody state={state} view={view} />);
      assert.match(html, /Routing is off/);
      assert.match(html, /Not recorded yet: no agent has worked a unit in this window/);
      assert.match(html, /Latest routing decision[\s\S]*Not recorded yet/);
      const card = renderToString(<Card card={{ unitId: "U1", source: null, title: null, tokens: 0, station: "Building", agent: "codex", routing: null, inspector: null, attempts: 1, costUsd: 0, signed: false, certificateId: null, blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [], checks: [] }} />);
      // With routing off, the agent came from policy, which the card says rather than "not recorded" (rehearsal 4).
      assert.match(card, /Agent set in policy/);
      const unassigned = renderToString(<Card card={{ unitId: "U2", source: null, title: null, tokens: 0, station: "Planned", agent: null, routing: null, inspector: null, attempts: 0, costUsd: 0, signed: false, certificateId: null, blockedBy: [], prNumber: null, halt: null, activity: null, agentOutput: [], planProgress: null, heldReasons: [], checks: [] }} />);
      assert.match(unassigned, /Routing: not recorded yet/);
    } finally {
      root.cleanup();
    }
  });
});
