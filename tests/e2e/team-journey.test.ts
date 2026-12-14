// the Team Server epic's exit test, PRD §9.1 J1–J7 and
// J11–J13: a team in its company roles works one Team Server over two
// repositories through the floor's API, as their browsers do. The Admin
// sets the team up; the Product Owner sends backlog tickets with their
// criteria; the line builds and certifies them on both repositories; the
// Delivery Lead runs the flow without policy; the Engineering Lead changes
// policy; the Engineer, Reviewer, QA, Executive, Auditor and Stakeholder each
// read what their role reads, and every action a role does not name is
// refused on the server. Real git, the none adapters, a scripted agent: no
// account. The two-week sprint with a design partner (docs/team-journey.md)
// is the same journey with people and real accounts.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { FloorAuth, type IdentityConfig } from "../../cli/src/floor/auth.ts";
import { createHub, type HubProject } from "../../cli/src/server/hub.ts";
import { liveServerMembership, readServerConfig, writeServerConfig } from "../../cli/src/server/server-config.ts";
import { serverPeople } from "../../cli/src/server/server-people.ts";
import { projectFloorHandler } from "../../cli/src/cli/floor.ts";
import { floorSettings } from "../../cli/src/services/control-context.ts";
import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT, type FixtureRepo } from "../examples/fixture-repo.ts";
import { raw, type Reply } from "../floor/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const CRITERION = [{ given: "a search term", when: "searched", then: "matching items are listed", check: "command.test_unit" }];

/** The team, in its company roles (ADR-078), and one person with a role on one project only. */
const TEAM: NonNullable<NonNullable<IdentityConfig["membership"]>["static"]> = [
  { id: "ada-admin", roles: ["admin"] },
  { id: "eli-eng-lead", roles: ["engineering_lead"] },
  { id: "dee-delivery", roles: ["delivery_lead"] },
  { id: "pat-po", roles: ["product_owner"] },
  { id: "eve-engineer", roles: ["engineer"] },
  { id: "quinn-qa", roles: ["qa"], owns_checks: ["*"] },
  { id: "rae-reviewer", roles: ["reviewer"] },
  { id: "aud-auditor", roles: ["auditor"] },
  { id: "exa-exec", roles: ["executive"] },
  { id: "sam-stakeholder", roles: ["stakeholder"], aliases: ["pat-po"] },
  { id: "wen-web-po", roles: [], project_roles: { web: ["product_owner"] } },
];

/** A scripted agent: builds what the check accepts, except for the tickets told to fail. */
function agent(failing: ReadonlySet<string>): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), failing.has(u) ? "bad\n" : "ok\n"); writeFileSync(join(w, `${u}.txt`), `${u}\n`); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

function repo(prefix: string): FixtureRepo {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), `## Backlog\n- [${prefix}-1] Add search\n- [${prefix}-2] Export a report\n\n## Ready\n\n## Done\n`);
  writeFileSync(join(f.root, "WORKFLOW.md"), readFileSync(join(f.root, "WORKFLOW.md"), "utf8").replace("  active_states: [Ready]", "  active_states: [Ready]\n  backlog_states: [Backlog]"));
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  for (const args of [["add", "-A"], ["commit", "-q", "-m", "team setup"]]) spawnSync("git", args, { cwd: f.root });
  return f;
}

describe("the team journey on one Team Server over two repositories (KT-321)", () => {
  let data: string;
  let web: FixtureRepo;
  let api: FixtureRepo;
  let server: Server;
  let port = 0;
  const cookies = new Map<string, string>();

  /** A signed-in request as `who`, on `project`, as their browser sends it. */
  const as = async (who: string, path: string, opts: { project?: string; body?: unknown } = {}): Promise<Reply & { json: () => Record<string, unknown> }> => {
    if (!cookies.has(who)) {
      const r = await raw(port, "/auth/local", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `user=${who}` });
      assert.equal(r.status, 303, `${who} signs in`);
      cookies.set(who, String(r.headers["set-cookie"]).split(";")[0]!);
    }
    const r = await raw(port, path, {
      method: opts.body === undefined ? "GET" : "POST",
      headers: { cookie: `${cookies.get(who)}; tera_project=${opts.project ?? "web"}`, ...(opts.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });
    return { ...r, json: () => JSON.parse(r.body) as Record<string, unknown> };
  };
  const denied = async (who: string, path: string, opts: { project?: string; body?: unknown } = {}, why = `${who} ${path}`) => assert.equal((await as(who, path, opts)).status, 403, `refused on the server: ${why}`);
  const allowed = async (who: string, path: string, opts: { project?: string; body?: unknown } = {}, why = `${who} ${path}`) => {
    const r = await as(who, path, opts);
    assert.notEqual(r.status, 403, `allowed: ${why} (${r.body.slice(0, 200)})`);
    assert.ok(r.status < 500, `${why}: ${r.status} ${r.body.slice(0, 200)}`);
    return r;
  };

  before(async () => {
    data = mkdtempSync(join(tmpdir(), "tera-team-"));
    web = repo("WEB");
    api = repo("API");
    const identity: IdentityConfig = { provider: "local", membership: { source: "static", static: TEAM } };
    writeServerConfig(data, { schema_version: 1, identity, projects: [{ name: "web", repo: web.root }, { name: "api", repo: api.root }] });
    const auth = new FloorAuth({ identity, publicUrl: () => `http://127.0.0.1:${port}`, secure: false, membership: liveServerMembership(data) });
    const roots = [{ name: "web", root: web.root }, { name: "api", root: api.root }];
    const portfolio = roots.map((p) => ({ id: p.name, team: "*", path: p.root }));
    const projects: HubProject[] = [];
    for (const p of roots) {
      const config = await loadConfig(p.root, REPO_ROOT);
      const people = serverPeople(data, () => [...config.certify.required_gates, "*"]);
      projects.push({ name: p.name, handler: projectFloorHandler(p.root, config, { auth, allowedHosts: ["127.0.0.1", "localhost"], projects: portfolio, project: p.name, settings: { ...floorSettings(p.root), people } }) });
    }
    server = createServer(createHub({ auth, projects: () => projects }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    web.cleanup();
    api.cleanup();
    rmSync(data, { recursive: true, force: true });
  });

  it("J13: the Admin sets the team up; nobody else changes who signs in, and the Admin changes no policy", async () => {
    const people = (await allowed("ada-admin", "/api/settings/people")).json() as { members: { id: string }[] };
    assert.equal(people.members.length, TEAM.length);
    const added = await allowed("ada-admin", "/api/actions/people", { body: { members: [...TEAM, { id: "nia-new", roles: ["engineer"] }] } });
    assert.equal(added.status, 202, added.body);
    assert.ok(readServerConfig(data).identity?.membership?.static?.some((m) => m.id === "nia-new"), "kept for every project, in server.yaml");
    assert.deepEqual((await as("nia-new", "/api/me")).json()["roles"], ["engineer"], "signs in at once with the role given");
    await allowed("ada-admin", "/api/connections");
    for (const who of ["eli-eng-lead", "dee-delivery", "pat-po", "eve-engineer", "aud-auditor"]) {
      await denied(who, "/api/actions/people", { body: { members: TEAM } });
      await denied(who, "/api/connections");
    }
    await denied("ada-admin", "/api/actions/settings", { body: { max_attempts: 3 } }, "an Admin connects and invites but sets no policy (ADR-078)");
  });

  it("J8 and J1: the Product Owner sends backlog tickets with their criteria on both repositories; a one-project Product Owner only on theirs", async () => {
    const backlog = (await allowed("pat-po", "/api/tracker/backlog")).json() as { tickets: { key: string }[] };
    assert.deepEqual(backlog.tickets.map((t) => t.key), ["WEB-1", "WEB-2"]);
    for (const [project, key] of [["web", "WEB-1"], ["web", "WEB-2"], ["api", "API-1"]] as const) {
      const sent = await allowed("pat-po", "/api/actions/intake", { project, body: { key, criteria: CRITERION } });
      assert.equal(sent.status, 202, sent.body);
      assert.equal(sent.json()["outcome"], "taken");
    }
    await denied("pat-po", "/api/actions/settings", { body: { max_attempts: 3 } }, "a Product Owner sets no policy");
    await denied("aud-auditor", "/api/actions/intake", { body: { key: "WEB-1", criteria: CRITERION } });
    await denied("sam-stakeholder", "/api/actions/intake", { body: { key: "WEB-1", criteria: CRITERION } }, "a Stakeholder asks; a Product Owner sends");
    await allowed("wen-web-po", "/api/tracker/backlog", { project: "web" });
    await denied("wen-web-po", "/api/tracker/backlog", { project: "api" }, "roles on web give nothing on api");
  });

  it("the line builds and certifies the sent tickets on both repositories; one that keeps failing stops typed", async () => {
    const webRun = await runOnce({ repoRoot: web.root, terafactoryRoot: REPO_ROOT, harness: agent(new Set(["WEB-2"])) });
    const apiRun = await runOnce({ repoRoot: api.root, terafactoryRoot: REPO_ROOT, harness: agent(new Set()) });
    const outcome = (d: (typeof webRun.dispatched)[number]) => [d.identifier, d.kind, d.kind === "verifying" ? d.certification : null];
    assert.deepEqual(webRun.dispatched.map(outcome).find(([id]) => id === "WEB-1"), ["WEB-1", "verifying", { kind: "decided", verdict: "CERTIFIED" }]);
    assert.equal(webRun.dispatched.find((d) => d.identifier === "WEB-2")?.kind, "halted");
    assert.deepEqual(apiRun.dispatched.map(outcome), [["API-1", "verifying", { kind: "decided", verdict: "CERTIFIED" }]]);
  });

  it("J9: the Delivery Lead runs the flow, recovers without changing policy, and reaches neither policy nor connections", async () => {
    await allowed("dee-delivery", "/api/floor");
    await denied("dee-delivery", "/api/actions/recover", { body: { unit_id: "WEB-2", action: "change_policy" } }, "a recovery that changes policy is the Engineering Lead's");
    await allowed("dee-delivery", "/api/actions/recover", { body: { unit_id: "WEB-2", action: "correct_input" } });
    await allowed("dee-delivery", "/api/actions/stop", { body: { scope: "line" } });
    await allowed("dee-delivery", "/api/actions/recover", { body: { scope: "line" } });
    await denied("dee-delivery", "/api/actions/settings", { body: { max_attempts: 3 } });
  });

  it("J2: the Engineering Lead reads and changes policy and takes the recovery that changes it", async () => {
    await allowed("eli-eng-lead", "/api/settings");
    await allowed("eli-eng-lead", "/api/actions/recover", { body: { unit_id: "WEB-2", action: "change_policy" } });
  });

  it("J3–J7: the Engineer, Reviewer, QA, Executive, Auditor and Stakeholder each read what their role reads, and no more", async () => {
    await allowed("eve-engineer", "/api/units/WEB-1");
    // A Reviewer's units are those waiting for their review on the git host (J3); with no git host there is none to open.
    // Signed in with nothing to review, the floor refuses them rather than showing an empty view.
    assert.deepEqual((await allowed("rae-reviewer", "/api/me")).json()["roles"], ["reviewer"]);
    await denied("rae-reviewer", "/api/units/WEB-1", {}, "no pull request waits for this Reviewer");
    const qa = (await allowed("quinn-qa", "/api/views/qa")).json() as { units?: { unit_id: string }[] };
    assert.ok(JSON.stringify(qa).includes("WEB-1"), "QA follows the criterion to its evidence");
    const history = (await allowed("aud-auditor", "/api/history")).json() as { records: { unit_id?: string; integrity: { status: string } }[] };
    const certified = history.records.filter((r) => r.unit_id === "WEB-1");
    assert.ok(certified.length > 0 && certified.every((r) => r.integrity.status === "verified"), `the auditor verifies the signed history: ${JSON.stringify(certified.map((r) => r.integrity))}`);
    await denied("aud-auditor", "/api/actions/stop", { body: { scope: "line" } }, "an Auditor has no live controls");
    const portfolio = (await allowed("exa-exec", "/api/portfolio")).json();
    assert.ok(["web", "api"].every((p) => JSON.stringify(portfolio).includes(`"${p}"`)), "the Executive sees both repositories");
    await denied("exa-exec", "/api/actions/stop", { body: { unit_id: "WEB-1" } });
    for (const who of ["eve-engineer", "rae-reviewer", "quinn-qa", "exa-exec", "sam-stakeholder"]) await denied(who, "/api/actions/settings", { body: { max_attempts: 3 } });
    await allowed("sam-stakeholder", "/api/me");
  });
});
