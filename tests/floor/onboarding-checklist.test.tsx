// what is left between a new project and its first certified change
// is shown on the hosted platform, each step done by a recorded fact.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { ChecklistPanel, minutesBetween, NextStepPanel, orgSteps, ProjectChecklist } from "../../floor-client/src/components/Onboarding.tsx";
import { projectChecklist } from "../../cli/src/floor/onboarding.ts";
import { fetchBacklog, NO_TRACKER_YET } from "../../cli/src/services/backlog.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import { engineeringLeads, OrgHome } from "../../floor-client/src/components/PlatformPages.tsx";
import type { Me, OrgView } from "../../floor-client/src/api.ts";
import { startFloor } from "./helpers.ts";
import { onPlatform } from "../../floor-client/src/components/App.tsx";

const ev = (type: string, ts: string, payload: Record<string, unknown> = {}): EventEnvelope => ({ type, ts, payload } as unknown as EventEnvelope);

describe("a project's checklist is projected from facts", () => {
  it("lists the steps in order, each done by what is recorded, and names who does it", () => {
    const none = projectChecklist({ trackerConnected: false, agentKeySaved: false, harness: "none", events: [] });
    assert.deepEqual(none.steps.map((s) => [s.id, s.done]), [["tracker", false], ["agent_key", false], ["agent", false], ["first_ticket", false], ["first_certified", false]]);
    assert.ok(none.steps.every((s) => s.who !== ""));
    const some = projectChecklist({ trackerConnected: true, agentKeySaved: true, harness: "claude-code", events: [ev("unit.state_changed", "2026-10-10T10:00:00.000Z")] });
    assert.deepEqual(some.steps.map((s) => s.done), [true, true, true, true, false]);
    assert.equal(some.first_ticket_at, "2026-10-10T10:00:00.000Z");
    const all = projectChecklist({ trackerConnected: true, harness: "codex", events: [ev("unit.state_changed", "2026-10-10T10:00:00.000Z"), ev("certify.decided", "2026-10-10T10:07:00.000Z", { verdict: "CERTIFIED" })] });
    assert.deepEqual(all.steps.map((s) => s.id), ["tracker", "agent", "first_ticket", "first_certified"], "where agents sign in on the machine there is no key step");
    assert.equal(minutesBetween(all.first_ticket_at, all.first_certified_at), 7);
    assert.equal(projectChecklist({ trackerConnected: true, harness: "codex", events: [ev("certify.decided", "2026-10-10T10:07:00.000Z", { verdict: "NOT_CERTIFIED" })] }).steps.at(-1)!.done, false, "only a CERTIFIED verdict counts");
  });

  it("is one line on the board naming the step to take now and who takes it, every step behind Show all (KT-671)", () => {
    const steps = projectChecklist({ trackerConnected: true, agentKeySaved: false, harness: "none", events: [] });
    const html = renderToString(<ProjectChecklist initial={{ ...steps }} setsUp />);
    assert.match(html, /<strong id="onboarding-getting-started">Getting started<\/strong><span class="chip">1 of 5 done<\/span>/, "counts the required steps");
    assert.match(html, /Next: <\/span><a[^>]*href="\/connections"[^>]*>Save an agent(&#39;|')s key<\/a><span class="muted"> · an Admin<\/span>/);
    assert.match(html, /<details class="onboarding__all"><summary>Show all steps<\/summary><ol class="onboarding__steps">/, "the rest, done ones too, only behind Show all");
    assert.match(html, /Later<\/li><li class="onboarding__step onboarding__step--later"><span aria-hidden="true">○<\/span><span>Choose the agent that builds<\/span>/, "a step not yet open is said quietly, with no link or owner");
  });

  it("is shown to whoever takes the next step, and to who sets the project up, and to no one else (KT-671)", () => {
    const greenfield = projectChecklist({ trackerConnected: false, agentKeySaved: true, harness: "codex", events: [], greenfield: { requiredChecks: 0 } });
    const describe = { ...greenfield, steps: greenfield.steps.map((s) => ({ ...s, yours: s.id === "describe" })) };
    assert.match(renderToString(<ProjectChecklist initial={describe} />), /Next: <\/span><a[^>]*>Describe what to build<\/a><span class="muted"> · the Product Owner/, "the Product Owner sees their step");
    const notYours = { ...greenfield, steps: greenfield.steps.map((s) => ({ ...s, yours: false })) };
    assert.equal(renderToString(<ProjectChecklist initial={notYours} />), "", "nothing to take here, and not setting the project up");
    assert.match(renderToString(<ProjectChecklist initial={notYours} setsUp />), /Getting started/);
  });

  it("leaves the board once the first change is certified, even if a step goes undone later, and Settings keeps what setup rests on (KT-671)", () => {
    const done = projectChecklist({ trackerConnected: true, harness: "codex", events: [ev("unit.state_changed", "2026-10-10T10:00:00.000Z"), ev("certify.decided", "2026-10-10T10:07:00.000Z", { verdict: "CERTIFIED" })] });
    assert.equal(renderToString(<ProjectChecklist initial={done} setsUp />), "", "nothing on the board");
    const undone = { ...done, steps: done.steps.map((s) => (s.id === "agent" ? { ...s, done: false } : s)) };
    assert.equal(renderToString(<ProjectChecklist initial={undone} setsUp />), "", "a step undone later is the line's notice to say, not the whole list again");
    const settings = renderToString(<ProjectChecklist initial={done} place="settings" />);
    assert.match(settings, /Ready: tracker connected, agent chosen, first ticket sent, first change certified/);
    assert.match(settings, /Show setup steps/);
    assert.match(settings, /certified 7 minutes after its ticket was sent/);
    assert.match(settings, /href="\/connections"[^>]*>Connections/);
    const before = projectChecklist({ trackerConnected: true, agentKeySaved: false, harness: "none", events: [] });
    assert.equal(renderToString(<ProjectChecklist initial={before} place="settings" />), "", "Settings says nothing until setup is done");
  });
});

describe("a new product's steps (KT-668, ADR-109, ADR-110)", () => {
  const evu = (type: string, unit: string, payload: Record<string, unknown> = {}): EventEnvelope => ({ type, ts: "2026-10-28T10:00:00Z", unit_id: unit, payload } as unknown as EventEnvelope);
  const planned = evu("unit.decomposed", "PLAN-1", { children: [{ ref: "skeleton", key: "WEB-1" }, { ref: "leads", key: "WEB-2" }], plan_digest: `sha256:${"0".repeat(64)}` });
  const ids = (events: EventEnvelope[], checks = 0, harness = "claude-code") => projectChecklist({ trackerConnected: false, agentKeySaved: harness !== "none", harness, events, greenfield: { requiredChecks: checks } }).steps;
  const next = (steps: ReturnType<typeof ids>) => steps.find((x) => !x.done && x.optional !== true)?.id;

  it("walks a new product through the agent, its description, the plan, the first change and its checks, in that order", () => {
    assert.deepEqual(ids([], 0, "none").map((x) => x.id), ["agent", "describe", "approve", "merge_first", "checks", "first_certified", "tracker"]);
    assert.equal(ids([], 0, "none").find((x) => x.id === "tracker")!.optional, true, "a new product needs no tracker to start");
    assert.equal(next(ids([], 0, "none")), "agent");
    assert.equal(next(ids([])), "describe");
    assert.equal(next(ids([evu("intake.received", "PLAN-1")])), "approve", "planning, not yet approved");
    assert.equal(next(ids([planned])), "approve");
    assert.equal(next(ids([planned, evu("intake.received", "WEB-1")])), "merge_first", "sending the skeleton approves the plan");
    const merging = ids([planned, evu("intake.received", "WEB-1")]);
    assert.equal(merging.find((x) => x.id === "merge_first")!.href, "/units/WEB-1", "the step opens the skeleton, where it is merged");
    assert.equal(next(ids([planned, evu("intake.received", "WEB-1"), evu("unit.merged", "WEB-1")])), "checks");
    assert.equal(next(ids([planned, evu("intake.received", "WEB-1"), evu("unit.merged", "WEB-1")], 2)), "first_certified");
    // A discarded plan is no plan: the product is described again.
    const discarded = evu("operator_action", "PLAN-1", { action: "discard_plan", target: "PLAN-1", outcome: "plan discarded before approval" });
    assert.equal(next(ids([evu("intake.received", "PLAN-1"), planned, discarded])), "describe");
    assert.equal(next(ids([evu("intake.received", "PLAN-1"), planned, discarded, evu("intake.received", "PLAN-2")])), "approve", "the words planned again");
    // Read as a question, nothing was planned: the product is described again.
    assert.equal(next(ids([evu("intake.received", "PLAN-1"), evu("plan.triaged", "PLAN-1", { kind: "research", reason: "A question." })])), "describe");
    // A planning unit stopped before its answer is no plan either.
    assert.equal(next(ids([evu("intake.received", "PLAN-1"), planned, discarded, evu("unit.state_changed", "PLAN-3", { from: "building", to: "halted" })])), "describe");
    assert.equal(next(ids([evu("unit.state_changed", "PLAN-3", { from: "building", to: "halted" }), evu("unit.state_changed", "PLAN-3", { from: "halted", to: "building" })])), "approve", "resumed, it is being written again");
  });

  it("is read again when the board's units move, so approving the plan moves Getting started on (KT-721)", async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!doctype html><div id=app></div>", { url: "http://localhost/" });
    let reads = 0;
    let stepDone = false;
    const step = (id: string, label: string, done: boolean) => ({ id, done, label, href: "/", who: "the Product Owner", yours: true });
    Object.assign(globalThis, { window: dom.window, document: dom.window.document, fetch: async () => (reads++, { ok: true, status: 200, json: async () => ({ steps: [step("approve", "Review the planned stories and approve the plan", stepDone), step("merge_first", "Review and merge the first story", false)], first_ticket_at: null, first_certified_at: null }) }) });
    const { render, h } = await import("preact");
    const app = dom.window.document.getElementById("app")!;
    const until = async (what: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 5000;
      while (!what() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.ok(what(), label);
    };
    try {
      render(h(ProjectChecklist, { refreshOn: "PLAN-1:superseded" }), app);
      await until(() => /Next: Review the planned stories and approve the plan/.test(app.textContent ?? ""), "read once");
      stepDone = true;
      render(h(ProjectChecklist, { refreshOn: "PLAN-1:superseded,WEB-1:queued" }), app);
      await until(() => /Next: Review and merge the first story/.test(app.textContent ?? ""), "the skeleton on the board: read again");
      assert.equal(reads, 2);
    } finally {
      render(null, app);
    }
  });

  it("is the checklist of a project's floor on the platform, whose /api/me names no organization", () => {
    assert.equal(onPlatform({ id: "a", roles: [] } as never, "/o/pilot02/p/internal-test/"), true);
    assert.equal(onPlatform({ id: "a", roles: [] } as never, "/"), false, "a Team Server keeps its own checklist");
  });

  it("marks the step to take now", () => {
    const html = renderToString(<ChecklistPanel title="Getting started" steps={ids([planned])} />);
    assert.match(html, /<li class="onboarding__step onboarding__step--next" aria-current="step"><span aria-hidden="true">→<\/span><a [^>]*>Review the planned stories and approve the plan<\/a>/);
    assert.equal((html.match(/aria-current="step"/g) ?? []).length, 1);
    // On the board, steps that cannot be taken yet are said quietly, under Later, with no link; an optional one keeps its link.
    const board = renderToString(<NextStepPanel steps={ids([planned])} />);
    assert.match(board, /<li class="onboarding__later" aria-hidden="true">Later<\/li><li class="onboarding__step onboarding__step--later"><span aria-hidden="true">○<\/span><span>Review and merge the first story, the app's starting point<\/span>/);
    assert.doesNotMatch(board, /<a [^>]*>(Review and merge the first story|Turn on the checks|See the first story certified)/);
    assert.match(board, /<a [^>]*>Connect the tracker the tickets come from<\/a>/);
    assert.doesNotMatch(html, /Later/, "an organization's steps are not in order: each keeps its link");
  });
});

describe("an organization's checklist", () => {
  const VIEW: OrgView = {
    organization: { slug: "acme", name: "Acme", join_domains: [], join_role: "stakeholder" },
    members: [{ account_id: "a1", email: "ana@acme.test", name: null, roles: ["admin"], signs_for: [] }],
    invitations: [], teams: [], projects: [], bindings: [], custom_roles: [], roles: ["admin", "engineering_lead"], sign_off_roles: [],
  };
  const me: Me = { id: "ana@acme.test", roles: ["admin"], provider: "oidc", platform_org: { slug: "acme", name: "Acme" }, actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, connect: true, manage_people: true } };

  it("orders GitHub, the delivery role and the project, and points at the project's own board last", () => {
    const steps = orgSteps({ githubAvailable: true, githubConnected: false, deliveryRoleHeld: false, projects: [], org: "acme", admin: true });
    assert.deepEqual(steps.map((s) => [s.id, s.done]), [["github", false], ["role", false], ["project", false], ["project_setup", false]]);
    const later = orgSteps({ githubAvailable: true, githubConnected: true, deliveryRoleHeld: true, projects: [{ slug: "web" }], org: "acme", admin: true });
    assert.deepEqual(later.map((s) => s.done), [true, true, true, false]);
    assert.equal(later.at(-1)!.href, "/o/acme/p/web/?setup=1");
    assert.equal(orgSteps({ githubAvailable: false, githubConnected: false, deliveryRoleHeld: false, projects: [], org: "acme", admin: true }).some((s) => s.id === "github"), false, "no GitHub step where the platform has no App");
  });

  it("shows on the organization's home until GitHub, a role and a project are in place", () => {
    const gh = { available: true, app: true, connections: [], waiting: [], appeared: [] };
    const html = renderToString(<OrgHome me={me} initial={VIEW} github={gh} section="projects" />);
    assert.match(html, /Connect GitHub \(an organization, your own account or a token\), or keep a project on Terafactory/);
    assert.match(html, /What do you want to start from\?/, "a new organization is offered the three ways to start");
    assert.match(html, /Give someone the Engineering Lead role/);
    const ready: OrgView = { ...VIEW, members: [{ ...VIEW.members[0]!, roles: ["admin", "engineering_lead"] }], projects: [{ id: "p1", slug: "web", name: "web", repo_url: "https://github.com/acme/web.git" }] };
    const html2 = renderToString(<OrgHome me={me} initial={ready} github={{ available: true, app: true, connections: [{ id: "c1", kind: "app" as const, host: "github.com", installation_id: 1, account_login: "acme", account_type: "Organization", repository_selection: "all", token_kind: null, token_expires_at: null, projects: 0, label: "acme (the App)", manage_url: "https://github.com/organizations/acme/settings/installations/1" }], waiting: [], appeared: [] }} section="projects" />);
    assert.doesNotMatch(html2, /Getting started/);
    assert.doesNotMatch(html2, /What do you want to start from\?/, "not open once there is a project");
    assert.match(html2, /\+ New project/, "but New project offers the same three");
    assert.match(html2, /Set up: GitHub acme · 1 project · Engineering Lead: ana@acme\.test/, "a set-up organization keeps a line of what it rests on");
    assert.match(html2, /Show setup steps/);
  });

  it("names whoever holds Engineering Lead by role or binding, and shows no summary to a viewer who cannot connect", () => {
    const bound: OrgView = {
      ...VIEW,
      members: [VIEW.members[0]!, { account_id: "a2", email: "bo@acme.test", name: "Bo", roles: ["stakeholder"], signs_for: [] }],
      projects: [{ id: "p1", slug: "web", name: "web", repo_url: "https://github.com/acme/web.git" }, { id: "p2", slug: "api", name: "api", repo_url: "https://github.com/acme/api.git" }],
      bindings: [{ id: "b1", role: "engineering_lead", project_id: "p1", account_id: "a2" } as never],
    };
    assert.deepEqual(engineeringLeads(bound), ["bo@acme.test"]);
    const connected = { available: true, app: true, connections: [{ id: "c1", kind: "app" as const, host: "github.com", installation_id: 1, account_login: "acme", account_type: "Organization", repository_selection: "all", token_kind: null, token_expires_at: null, projects: 0, label: "acme (the App)", manage_url: "https://github.com/organizations/acme/settings/installations/1" }], waiting: [], appeared: [] };
    assert.match(renderToString(<OrgHome me={me} initial={bound} github={connected} section="projects" />), /2 projects · Engineering Lead: bo@acme\.test/);
    const reader: Me = { ...me, roles: ["stakeholder"], actions: { ...me.actions!, connect: false, manage_people: false } };
    assert.doesNotMatch(renderToString(<OrgHome me={reader} initial={bound} github={connected} section="projects" />), /Set up:|Show setup steps/);
    const noGithub = renderToString(<OrgHome me={me} initial={{ ...bound, members: [{ ...VIEW.members[0]!, roles: ["admin", "engineering_lead"] }], bindings: [] }} github={{ available: false, app: false, connections: [], waiting: [], appeared: [] }} section="projects" />);
    assert.match(noGithub, /Set up: 2 projects · Engineering Lead: ana@acme\.test/, "no GitHub fact where the platform has no App");
  });

  it("is a panel with who does each step and an optional marker", () => {
    const html = renderToString(<ChecklistPanel title="Getting started" steps={[{ id: "a", done: false, label: "Do a", href: "/a", who: "an Admin" }, { id: "b", done: false, label: "Do b", href: "/b", who: "anyone", optional: true }]} />);
    assert.match(html, /· an Admin/);
    assert.match(html, /\(optional\)/);
  });
});

describe("a tracker passed on purpose at setup (KT-436)", () => {
  const skipped = ev("operator_action", "2026-10-11T09:00:00.000Z", { action: "skip_tracker", outcome: "no tracker for now" });
  it("is said as no tracker yet, never as connected, and a tracker connected later wins", () => {
    const steps = projectChecklist({ trackerConnected: false, harness: "codex", events: [skipped] }).steps;
    assert.deepEqual(steps[0], { id: "no_tracker", done: true, optional: true, label: "No tracker for now: work comes from your plans and Add work until one is connected", href: "/connections", who: "an Admin", takes: "configure_connections" });
    assert.equal(projectChecklist({ trackerConnected: true, harness: "codex", events: [skipped] }).steps[0]!.id, "tracker");
    const line = renderToString(<ProjectChecklist place="settings" initial={{ steps: projectChecklist({ trackerConnected: false, harness: "codex", events: [skipped, ev("unit.state_changed", "2026-10-11T10:00:00.000Z"), ev("certify.decided", "2026-10-11T10:05:00.000Z", { verdict: "CERTIFIED" })] }).steps, first_ticket_at: null, first_certified_at: null }} />);
    assert.match(line, /Ready: no tracker yet, agent chosen/);
  });

  it("is recorded on the project by whoever may change connections, and the checklist reads it", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-skip-tracker-"));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    writeFileSync(join(root, "README.md"), "x\n");
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "ada", roles: ["admin"] }, { id: "rey", roles: ["reviewer"] }] } }, { connections: {} as never });
    const post = () => floor.call("/api/actions/connect-skip-tracker", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    try {
      await floor.signIn("rey");
      assert.equal((await post()).status, 403, "a reviewer may not decide the project's connections");
      await floor.signIn("ada");
      assert.equal((await post()).status, 202);
      const body = JSON.parse((await floor.call("/api/onboarding")).body) as { steps: { id: string; done: boolean }[] };
      assert.deepEqual(body.steps[0], { id: "no_tracker", done: true, optional: true, label: "No tracker for now: work comes from your plans and Add work until one is connected", href: "/connections", who: "an Admin", takes: "configure_connections", yours: true });
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("on the platform, tracker none shows the stories the factory planned, and says how work comes in when there are none (KT-436, ADR-109)", () => {
  it("reads the planned stories from kanban.md, and with none names how work comes in", async () => {
    const data = mkdtempSync(join(tmpdir(), "tera-no-tracker-"));
    const checkout = join(data, "orgs", "o1", "repos", "web");
    mkdirSync(join(data, "orgs", "o1", "settings", "web"), { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(data, "orgs", "o1", "settings", "web", "current.json"), "{}");
    writeFileSync(join(checkout, "kanban.md"), "## Backlog\n- [DEMO-1] One\n");
    const kanban = { kind: "kanban" as const, kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: ["Backlog"] };
    const saved = process.env["TERA_PLATFORM_DATA"];
    try {
      assert.equal((await fetchBacklog(checkout, kanban)).kind, "ok", "off the platform kanban.md is the tracker");
      process.env["TERA_PLATFORM_DATA"] = data;
      const hosted = await fetchBacklog(checkout, kanban);
      assert.deepEqual(hosted.kind === "ok" && hosted.tickets.map((t) => t.key), ["DEMO-1"], "a plan's stories are in the Backlog, so Approve can send the first");
      writeFileSync(join(checkout, "kanban.md"), "## Backlog\n");
      assert.deepEqual(await fetchBacklog(checkout, kanban), { kind: "not_set_up", detail: NO_TRACKER_YET });
    } finally {
      if (saved === undefined) delete process.env["TERA_PLATFORM_DATA"];
      else process.env["TERA_PLATFORM_DATA"] = saved;
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("GET /api/onboarding", () => {
  it("answers those who set the project up, from the project's facts, and refuses the rest", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-checklist-"));
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
    writeFileSync(join(root, "README.md"), "x\n");
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "lee", roles: ["engineering_lead"] }, { id: "rey", roles: ["reviewer"] }, { id: "pat", roles: ["product_owner"] }] } }, {});
    try {
      await floor.signIn("rey");
      assert.equal((await floor.call("/api/onboarding")).status, 403);
      await floor.signIn("lee");
      const r = await floor.call("/api/onboarding");
      assert.equal(r.status, 200, r.body);
      const body = JSON.parse(r.body) as { steps: { id: string; done: boolean; yours: boolean }[] };
      assert.deepEqual(body.steps.map((s) => s.id), ["tracker", "agent", "first_ticket", "first_certified"]);
      assert.ok(body.steps.every((s) => !s.done));
      assert.deepEqual(body.steps.map((s) => s.yours), [false, true, true, false], "the viewer is told which steps are theirs to take (KT-671)");
      await floor.signIn("pat");
      const po = JSON.parse((await floor.call("/api/onboarding")).body) as { steps: { id: string; yours: boolean }[] };
      assert.deepEqual(po.steps.filter((s) => s.yours).map((s) => s.id), ["first_ticket"], "the Product Owner reads it for the steps they take");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
