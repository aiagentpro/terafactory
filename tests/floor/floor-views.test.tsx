// W6-FLOOR-003: the floor-level views (andon inbox, DAG with blast
// radius, timeline, cost, throughput, policy), the Agents view, the shell,
// and the stale and line-stopped states. docs/design.md §13.7; FR-FLOOR-03.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";
import { request } from "node:http";

import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { floorViewFor } from "../../cli/src/floor/view.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { listRuns, runEventsPath } from "../../cli/src/audit/event-chain.ts";
import type { FloorContext } from "../../cli/src/floor/floor-api.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { agentsView, andonInbox, blastRadius, costView, dagView, isStale, STALE_AFTER_MS, throughputView, timelineView } from "../../floor-client/src/views.ts";
import { pathOf, routeOf, titleFor } from "../../floor-client/src/router.ts";
import { FloorView } from "../../floor-client/src/components/App.tsx";
import { AndonInboxView, CostPanel, DagViewPanel, FloorTabs, PolicyPanel, ThroughputPanel, TimelinePanel } from "../../floor-client/src/components/FloorViews.tsx";
import { AgentsBody } from "../../floor-client/src/components/AgentsPage.tsx";
import { Sidebar } from "../../floor-client/src/components/Shell.tsx";
import type { Me } from "../../floor-client/src/api.ts";
import { SAMPLE_POLICY, seedSampleFloor } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const OPERATOR: Me = { id: "op", roles: ["admin", "engineering_lead"], provider: "local", actions: { stop_unit: true, stop_line: true, recover: true, add_work: true }, work_entry: "kanban" };
const EMPTY: FactoryState = { runs: {}, units: {}, frontier: [], wip: {}, throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 }, projection: { last_event_id: null, age_ms: 0 } };
const NOW = Date.parse("2026-09-26T12:00:00Z");

function unit(over: Partial<FactoryState["units"][string]> & { run_id: string }): FactoryState["units"][string] {
  return { state: "building", station: "Building", ...over };
}
function run(over: Partial<FactoryState["runs"][string]> = {}): FactoryState["runs"][string] {
  return { source: "tracker:jira:X", status: "in_progress", policy_digest: null, budget: {}, started_at: "2026-09-26T00:00:00Z", ...over };
}

describe("floor view models", () => {
  let root: string;
  let state: FactoryState;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-views-"));
    seedSampleFloor(root);
    state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date() }), ["engineering_lead"], () => ({}));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("andon inbox lists stops and unclear results, sorted and filtered", () => {
    const all = andonInbox(state, "unit");
    assert.deepEqual(all.map((i) => [i.unitId, i.kind]), [["ENG-36", "stopped"], ["KT-201", "stopped"]], "GH-80's unclear check no longer blocks: it is certified");
    assert.deepEqual(all[1]!.recovery, ["Correct input", "Change policy"]);
    assert.ok(all.every((i) => i.since !== null), "each stop records when it happened");
    assert.deepEqual(andonInbox(state, "station").map((i) => i.unitId), ["ENG-36", "KT-201"], "Building before Testing");
    assert.deepEqual(andonInbox(state, "oldest", "unclear"), []);
    const unclear: FactoryState = { ...EMPTY, units: { U: unit({ run_id: "R", state: "verifying", station: "Testing", gates: { security: { outcome: "INCONCLUSIVE" }, lint: { outcome: "PASS" } } }) } };
    assert.deepEqual(andonInbox(unclear).map((i) => [i.kind, i.cause]), [["unclear", "Unclear result from security"]]);
    assert.deepEqual(andonInbox(EMPTY), []);
  });

  it("DAG layers blockers before what they block, marks outside tickets, and survives a cycle", () => {
    const s: FactoryState = {
      ...EMPTY,
      runs: { R1: run(), R2: run({ blocked_by: ["A"] }), R3: run({ blocked_by: ["B", "EXT-9"] }), R4: run({ blocked_by: ["D"] }), R5: run({ blocked_by: ["C"] }) },
      units: { A: unit({ run_id: "R1" }), B: unit({ run_id: "R2" }), C: unit({ run_id: "R3" }), C2: unit({ run_id: "R4" }), D: unit({ run_id: "R5" }) },
    };
    const dag = dagView(s);
    const depth = Object.fromEntries(dag.nodes.map((n) => [n.id, n.depth]));
    assert.equal(depth["A"], 0);
    assert.equal(depth["B"], 1);
    assert.equal(depth["C"], 2);
    assert.equal(dag.nodes.find((n) => n.id === "EXT-9")?.state, "outside");
    assert.deepEqual(blastRadius(dag, "A"), ["B", "C", "C2", "D"], "everything downstream of A, transitively");
    assert.deepEqual(blastRadius(dag, "C2"), []);
    const cyclic: FactoryState = { ...EMPTY, runs: { R1: run({ blocked_by: ["B"] }), R2: run({ blocked_by: ["A"] }) }, units: { A: unit({ run_id: "R1" }), B: unit({ run_id: "R2" }) } };
    assert.equal(dagView(cyclic).nodes.length, 2);
    assert.deepEqual(dagView(EMPTY), { nodes: [], independent: [], edges: [], depth: 0 });
    const lone: FactoryState = { ...s, units: { ...s.units, Z: unit({ run_id: "RZ" }) }, runs: { ...s.runs, RZ: run() } };
    assert.deepEqual(dagView(lone).independent.map((n) => n.id), ["Z"], "a unit with no dependency either way is listed apart");
  });

  it("timeline draws attempts that ended in the window and counts peak parallelism", () => {
    const at = (iso: string, ms: number) => ({ attempt_no: 1, terminal_state: "turn_complete", ended_at: iso, duration_ms: ms });
    const s: FactoryState = {
      ...EMPTY,
      units: {
        A: unit({ run_id: "R", attempts: [at("2026-09-26T11:00:00Z", 3_600_000)], agent: "codex" }),
        B: unit({ run_id: "R", attempts: [at("2026-09-26T10:30:00Z", 3_600_000)] }),
        C: unit({ run_id: "R", attempts: [at("2026-09-24T10:30:00Z", 60_000)] }),
        D: unit({ run_id: "R", attempts: [{ attempt_no: 1, terminal_state: "stopped" }] }),
      },
    };
    const t = timelineView(s, NOW);
    assert.deepEqual(t.rows.map((r) => r.unitId), ["B", "A"], "earliest first; old and untimed attempts are not drawn");
    assert.equal(t.peakParallel, 2);
    assert.equal(timelineView(EMPTY, NOW).rows.length, 0);
  });

  it("cost sorts units, totals spend and groups by agent", () => {
    const c = costView(state, "usd");
    assert.equal(c.rows[0]!.unitId, "ENG-36");
    assert.ok(c.rows.every((r, i) => i === 0 || c.rows[i - 1]!.usd >= r.usd));
    assert.deepEqual(costView(state, "unit").rows.map((r) => r.unitId), [...c.rows.map((r) => r.unitId)].sort());
    assert.equal(c.byAgent[0]!.agent, "codex");
    assert.equal(Math.round(c.totalUsd * 100) / 100, 28.42);
    assert.deepEqual(costView(EMPTY), { rows: [], totalUsd: 0, costPerCertified: null, byAgent: [] });
  });

  it("throughput reads the seven daily windows, and says when there is nothing", () => {
    const t = throughputView(state);
    assert.equal(t.days.length, 7);
    assert.equal(t.days.at(-1)!.certified, 4);
    assert.equal(t.empty, false);
    assert.equal(throughputView(EMPTY).empty, true);
  });

  it("agents: none for a role without routing telemetry, rates for one with it", () => {
    const rows = agentsView(state)!;
    assert.deepEqual(rows.map((r) => r.agent), ["codex", "opencode", "claude-code", "kimi-code"]);
    assert.equal(rows[0]!.firstPassRate, 1);
    assert.equal(agentsView(EMPTY), null);
  });

  it("calls a view stale after three missed refreshes", () => {
    assert.equal(isStale(NOW - STALE_AFTER_MS, NOW), false);
    assert.equal(isStale(NOW - STALE_AFTER_MS - 1, NOW), true);
    assert.equal(isStale(null, NOW), false);
  });
});

describe("routes", () => {
  it("maps every deep link and back", () => {
    for (const path of ["/", "/floor/andon", "/floor/dag", "/floor/timeline", "/floor/cost", "/floor/throughput", "/floor/policy", "/agents", "/git", "/history", "/units/KT-1", "/records/cert-1"]) {
      assert.equal(pathOf(routeOf(path)), path);
    }
    assert.deepEqual(routeOf("/floor/nope"), { kind: "missing" });
    assert.deepEqual(routeOf("/units/A%2FB"), { kind: "unit", id: "A/B" });
  });
});

describe("floor view rendering", () => {
  let root: string;
  let state: FactoryState;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-views-render-"));
    seedSampleFloor(root);
    state = floorViewFor(projectFactoryState(loadFactoryEvents(root), { now: new Date() }), ["engineering_lead"], () => ({}));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("marks the current floor view in the tab strip", () => {
    const html = renderToString(<FloorTabs current="dag" />);
    assert.match(html, /<a href="\/floor\/dag" aria-current="page">Dependencies<\/a>/);
    assert.match(html, /<a href="\/">Board<\/a>/);
  });

  it("names the stops tab in plain words, with how many need a person on it", () => {
    const due = renderToString(<FloorTabs current="board" needsPerson={2} />);
    assert.match(due, /<a href="\/floor\/andon" title="The andon:[^"]*">Needs a person<span class="tab-count tab-count--due">2<\/span><\/a>/);
    assert.doesNotMatch(due, />Andon/);
    assert.match(renderToString(<FloorTabs current="board" needsPerson={0} />), /<span class="tab-count">0<\/span>/);
  });

  it("goes stale: warns with the as-of time, pauses controls and offers Reconnect now", () => {
    const html = renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: NOW - STALE_AFTER_MS - 1000 }} me={OPERATOR} now={NOW} onReconnect={() => undefined} />);
    assert.match(html, /The floor has not updated since/);
    assert.match(html, />Reconnect now</);
    const controls = [...html.matchAll(/<button([^>]*class="action__button[^"]*"[^>]*)>([^<]*)<\/button>/g)].filter((m) => m[2] !== "Reconnect now");
    assert.ok(controls.length > 0);
    for (const m of controls) assert.match(m[1]!, /disabled/, m[2]);
    const live = renderToString(<FloorView feed={{ kind: "live", view: state, receivedAt: NOW }} me={OPERATOR} now={NOW} />);
    assert.doesNotMatch(live, /has not updated/);
  });

  it("says who stopped the line and when", () => {
    const stopped = { ...state, line: { stopped: true, by: "priya", at: "2026-09-26T09:00:00Z" } };
    assert.match(renderToString(<FloorView feed={{ kind: "live", view: stopped, receivedAt: NOW }} me={OPERATOR} now={NOW} />), /The line was stopped by priya at/);
  });

  it("renders each floor-level view, and each one's empty state", () => {
    assert.match(renderToString(<AndonInboxView state={state} />), /KT-201[\s\S]*Stopped/);
    assert.match(renderToString(<AndonInboxView state={EMPTY} />), /Nothing needs a person/);
    assert.match(renderToString(<AndonInboxView state={state} initialFilter="unclear" />), /Nothing matches this filter/);
    assert.match(renderToString(<DagViewPanel state={state} />), /No unit waits on another[\s\S]*Independent: 11 units wait on nothing/);
    assert.match(renderToString(<DagViewPanel state={EMPTY} />), /No units yet/);
    assert.match(renderToString(<TimelinePanel state={state} now={Date.now()} />), /At most \d+ ran at once/);
    assert.match(renderToString(<TimelinePanel state={EMPTY} now={NOW} />), /No attempts in the last 24 hours/);
    assert.match(renderToString(<CostPanel state={state} />), /By agent/);
    assert.match(renderToString(<CostPanel state={EMPTY} />), /Nothing spent yet/);
    assert.match(renderToString(<ThroughputPanel state={state} />), /<th scope="col">Day<\/th>/);
    assert.match(renderToString(<ThroughputPanel state={EMPTY} />), /Nothing certified this week/);
    // The Agents view renders only what /api/views/agents reports (; tests/floor/agents-view.test.tsx).
    const none = { window: { since: "2026-08-28T00:00:00.000Z", until: "2026-09-27T00:00:00.000Z" }, statistics: [], overall: [], by_agent: { overall: [], statistics: [] }, daily: [], kinds: ["default"], routing: { on: false, since: null, preferred: {}, samples_needed: {}, min_samples: 3 }, decisions: [], limited: [], inspections: [] };
    const agents = renderToString(<AgentsBody state={state} view={none} />);
    assert.match(agents, /Record by kind of work[\s\S]*Not recorded yet/, "no telemetry: never an estimate");
    assert.match(agents, /Latest routing decision[\s\S]*Not recorded yet/);
    assert.doesNotMatch(agents, /<button/, "benchmark sharing is policy, not a switch here");
  });

  it("renders the policy at the level the role reads, and says when it is hidden or changed", () => {
    const doc = { max_attempts: 3, budget: { usd_per_ticket: 5 } };
    const full = renderToString(<PolicyPanel initial={{ kind: "ok", policy: { status: "available", run_id: "RUN-1", run_digest: SAMPLE_POLICY, current_digest: `sha256:${"b".repeat(64)}`, level: "full", document: doc } }} />);
    assert.match(full, /max_attempts[\s\S]*3/);
    assert.match(full, /The policy has changed since this run started/);
    assert.match(renderToString(<PolicyPanel initial={{ kind: "ok", policy: { status: "available", run_id: "RUN-1", run_digest: SAMPLE_POLICY, current_digest: SAMPLE_POLICY, level: "summary", document: doc } }} />), /reads the limits, not the whole policy/);
    assert.match(renderToString(<PolicyPanel initial={{ kind: "denied", detail: "x" }} />), /Hidden for your role/);
    assert.match(renderToString(<PolicyPanel initial={{ kind: "ok", policy: { status: "not_recorded" } }} />), /Not recorded yet/);
  });

  it("shows projects, agents and the running WORKFLOW.md in the sidebar", () => {
    const html = renderToString(<Sidebar me={OPERATOR} route={{ kind: "floor", view: "board" }} state={state} shell={{ project: { name: "demo", default_branch: "main", trackers: ["kanban.md"] }, workflow_digest: `sha256:${"c".repeat(64)}`, git: null, portfolio: true }} />);
    assert.match(html, /class="project-card__name">demo<\/span><span class="project-card__status">2 stops need a person/);
    assert.match(html, /Codex[\s\S]*100% first pass/);
    // An agent that has only inspected is on the line too, and is listed by that record.
    const withInspector = { ...state, agents: { ...state.agents, "lint-inspector": { units_working: 0, certified: 0, first_pass_certified: 0, cost_per_certified_change_usd: 0, inspected: 1 } } };
    const rail = renderToString(<Sidebar me={OPERATOR} route={{ kind: "floor", view: "board" }} state={withInspector} shell={{ project: { name: "demo", default_branch: "main", trackers: ["kanban.md"] }, workflow_digest: `sha256:${"c".repeat(64)}`, git: null, portfolio: true }} />);
    assert.match(rail, /lint-inspector<\/span><span class="rail__agent-stats">1 inspected · nothing certified yet</);
    assert.doesNotMatch(rail, /0 working/);
    assert.doesNotMatch(html, /Standard work|ccccccc/, "the instructions' fingerprint is not a person's concern on the rail");
    assert.match(html, /<a href="\/agents" class="rail__more">Compare/);
    assert.match(html, /<a href="\/" class="brand" aria-label="terafactory: open the floor">/, "the brand opens the floor");
    assert.match(html, /<a href="\/" class="project-card project-card--wait"/, "the project opens its floor and shows the line's state by colour and words");
    assert.doesNotMatch(html, /Line setup|Work comes from|Tickets from/, "where work comes from is said in Connections, the checklist and the Backlog, not on the rail");
  });

  it("lists Access & roles directly below Settings, and Team after the setup links, Access only to those who may change policy (KT-230)", () => {
    const shell = { project: { name: "demo", default_branch: "main", trackers: ["kanban.md"] }, workflow_digest: null, git: null, portfolio: false };
    const html = renderToString(<Sidebar me={{ ...OPERATOR, views: { ...OPERATOR.views, team: true }, actions: { stop_unit: true, stop_line: true, recover: true, add_work: true, connect: true, configure: true, manage_people: true } }} route={{ kind: "people" }} state={state} shell={shell} />);
    assert.match(html, /href="\/settings"[^>]*>[\s\S]*?Settings<\/span><\/a><a href="\/people" class="nav-link" aria-current="page"[\s\S]*?Access &amp; roles<\/span><\/a>/);
    // Setup first, then the team's own view: Connections, Settings, Access & roles, Team.
    // In the Manage section: a person's own homes are listed above it under Your views.
    const manage = html.slice(html.indexOf('id="rail-manage"'));
    const order = ["/connections", "/settings", "/people", "/team"].map((href) => manage.indexOf(`href="${href}"`));
    assert.ok(order.every((at, i) => at !== -1 && (i === 0 || at > order[i - 1]!)), `Manage in order: ${order.join(", ")}`);
    assert.doesNotMatch(html, /People &amp; Teams/);
    assert.doesNotMatch(renderToString(<Sidebar me={{ ...OPERATOR, roles: ["engineer"] }} route={{ kind: "floor", view: "board" }} state={state} shell={shell} />), /href="\/people"/);
    assert.deepEqual(routeOf("/people"), { kind: "people" });
    assert.equal(titleFor({ kind: "people" }), "People · terafactory floor");
  });
});

describe("shell and policy routes", () => {
  let root: string;
  let floor: TestFloor;
  const context: FloorContext = {
    project: { name: "demo", defaultBranch: "main", trackers: ["jira"] },
    workflowDigest: () => `sha256:${"d".repeat(64)}`,
    policy: async () => ({ digest: SAMPLE_POLICY, document: { max_attempts: 3, max_concurrent: 2, harness: "codex", budget: { usd_per_ticket: 5 } } }),
  };
  const members = [{ id: "op", roles: ["admin" as const, "engineering_lead" as const] }, { id: "mgr", roles: ["executive" as const] }, { id: "req", roles: ["stakeholder" as const] }];
  const policyReads = (): number => listRuns(root).flatMap((id) => readEventLog(runEventsPath(root, id))).filter((e) => e.type === "operator.sensitive_read" && (e.payload as { field_class: string }).field_class === "policy").length;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-shell-"));
    seedSampleFloor(root);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } }, { context });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the shell to a viewer of the floor, and refuses one who sees nothing", async () => {
    await floor.signIn("op");
    const shell = JSON.parse((await floor.call("/api/shell")).body);
    assert.deepEqual(shell.project, { name: "demo", default_branch: "main", trackers: ["jira"] });
    assert.equal(shell.workflow_digest, `sha256:${"d".repeat(64)}`);
    assert.equal(shell.git.branch, "main");
    assert.equal(shell.git.head, null, "not a git repository: no head, not a guess");
    await floor.signIn("req");
    assert.equal((await floor.call("/api/shell")).status, 403);
  });

  it("gives the operator the whole policy, audited first, and the manager the limits only", async () => {
    await floor.signIn("op");
    const before = policyReads();
    const full = JSON.parse((await floor.call("/api/policy")).body);
    assert.equal(full.level, "full");
    assert.equal(full.document.harness, "codex");
    assert.equal(policyReads(), before + 1, "one policy read, on the run's chain");
    await floor.signIn("mgr");
    const summary = JSON.parse((await floor.call("/api/policy")).body);
    assert.equal(summary.level, "summary");
    assert.deepEqual(Object.keys(summary.document).sort(), ["budget", "max_attempts", "max_concurrent"]);
    await floor.signIn("req");
    const denied = await floor.call("/api/policy");
    assert.equal(denied.status, 403);
    assert.equal(JSON.parse(denied.body).failure_mode, "authz.denied");
  });

  it("says not recorded without project context or runs", async () => {
    const bare = await startFloor(root);
    try {
      await bare.signIn("local-admin");
      assert.deepEqual(JSON.parse((await bare.call("/api/policy")).body), { status: "not_recorded" });
      assert.deepEqual(JSON.parse((await bare.call("/api/shell")).body), { project: null, workflow_digest: null, git: null, portfolio: false, line: { running: false, stops: 2 }, policy: { pending: false, trusted: null } });
    } finally {
      await bare.close();
    }
  });

  it("re-sends the floor on the refresh interval even when nothing happened", async () => {
    const quick = await startFloor(root, { provider: "local", membership: { source: "static", static: members } }, { refreshMs: 50, pollMs: 10 });
    await quick.signIn("op");
    const count = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: quick.port, path: "/api/floor/stream", headers: { cookie: quick.cookie } }, (res) => {
        let n = 0;
        res.on("data", (c: Buffer) => { n += (c.toString().match(/event: floor/g) ?? []).length; });
        setTimeout(() => { req.destroy(); resolve(n); }, 400);
      });
      req.on("error", reject);
      req.end();
    });
    await quick.close();
    assert.ok(count >= 3, `expected repeated snapshots, got ${count}`);
  });
});

describe("read model for the views", () => {
  it("projects Waits on from recorded blockers until the blocker is certified", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-waits-"));
    try {
      const W = { kind: "system" as const, component: "scheduler" };
      const dir = (id: string): string => join(root, ".terafactory", "runtime", "runs", id);
      const a = RunRegistry.create(dir("RA"), "tracker:jira:A", W, undefined, { runId: "RA" });
      a.transitionUnit("A", "planned", W);
      const b = RunRegistry.create(dir("RB"), "tracker:jira:B", W, undefined, { runId: "RB" });
      b.recordRunEvent("intake.received", { source_key: "tracker:jira:B", blocked_by: ["A", "OUT-1"] }, { kind: "system", component: "intake" });
      b.transitionUnit("B", "planned", W);
      let s = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
      assert.deepEqual(s.units["B"]!.blocked_by, ["A"], "a blocker not on this floor is drawn in the DAG, not waited on");
      a.transitionUnit("A", "building", W);
      a.transitionUnit("A", "verifying", W);
      a.transitionUnit("A", "certified", { kind: "system", component: "certifier" });
      s = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
      assert.deepEqual(s.units["B"]!.blocked_by, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
