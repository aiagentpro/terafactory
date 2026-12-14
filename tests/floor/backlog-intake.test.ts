// and (ADR-063): the floor shows the tracker's tickets that
// wait in the WORKFLOW.md backlog states, and taking one into the factory —
// what a drag onto the factory sends — moves the kanban.md card (with its
// description) under the active state, or assigns and activates the ticket
// in a networked tracker, and records its intake at once. Refusals are typed
// and change nothing; only roles that may enter work see or take tickets.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { listBacklog, takeIntoFactory, BacklogError } from "../../cli/src/services/backlog.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const KANBAN = `## Backlog
- [DEMO-2] Keep a local write queue #sync (p2)
  Implement FR-1 in src/queue.ts.
  DEMO-2-AC1: given ops, when listed, then in order (check: command.test_unit::lists in order).
- [DEMO-3] Resolve conflicts (p2)

## Ready
- [DEMO-1] Item model

## Done
`;
const USERS = [{ id: "op", roles: ["admin" as const, "engineering_lead" as const] }, { id: "aud", roles: ["auditor" as const] }];
const control = (backlogStates: readonly string[]): FloorControls => ({
  deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
  tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates },
});
const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };

describe("the backlog on the floor, and taking a ticket into the factory (kanban.md)", () => {
  let root: string;
  let floor: TestFloor;
  const post = (body: unknown) => floor.call("/api/actions/intake", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-backlog-"));
    writeFileSync(join(root, "kanban.md"), KANBAN);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: USERS } }, { controls: control(["Backlog"]) });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("lists the tickets waiting in the backlog states with their description, and never the active ones", async () => {
    await floor.signIn("op");
    const r = await floor.call("/api/tracker/backlog");
    assert.equal(r.status, 200);
    const backlog = JSON.parse(r.body);
    assert.equal(backlog.kind, "ok");
    assert.deepEqual(backlog.tickets.map((t: { key: string; ready?: boolean }) => [t.key, t.ready === true]), [["DEMO-1", true], ["DEMO-2", false], ["DEMO-3", false]], "a Ready card shows too, marked ready");
    assert.equal(backlog.tickets[1].description, "Implement FR-1 in src/queue.ts.\nDEMO-2-AC1: given ops, when listed, then in order (check: command.test_unit::lists in order).");
    assert.deepEqual(backlog.tickets[1].labels, ["sync"]);
  });

  it("does not show the backlog to a role that may not enter work", async () => {
    await floor.signIn("aud");
    assert.equal((await floor.call("/api/tracker/backlog")).status, 403);
    const r = await post({ key: "DEMO-2" });
    assert.equal(r.status, 403);
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Backlog\n- \[DEMO-2\]/, "a denied intake changes nothing");
  });

  it("takes a ticket in: the card and its description move under Ready, and the unit is on the floor at once", async () => {
    await floor.signIn("op");
    const r = await post({ key: "DEMO-2" });
    assert.equal(r.status, 202);
    assert.deepEqual(JSON.parse(r.body), { ok: true, outcome: "taken", units: ["DEMO-2"], line: "unavailable" }, "this floor cannot start the line, and says so");
    const text = readFileSync(join(root, "kanban.md"), "utf8");
    assert.equal(text, "## Backlog\n- [DEMO-3] Resolve conflicts (p2)\n\n## Ready\n- [DEMO-1] Item model\n- [DEMO-2] Keep a local write queue #sync (p2)\n  Implement FR-1 in src/queue.ts.\n  DEMO-2-AC1: given ops, when listed, then in order (check: command.test_unit::lists in order).\n\n## Done\n");
    const unit = projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units["DEMO-2"];
    assert.equal(unit?.state, "queued");
    const events = readEventLog(join(root, ".terafactory", "runtime", "runs", unit!.run_id, "events.jsonl"));
    assert.deepEqual(events.filter((e) => e.type === "operator_action").map((e) => [e.actor.id, (e.payload as { action: string }).action]), [["op", "intake"]]);
    assert.deepEqual(JSON.parse((await floor.call("/api/tracker/backlog")).body).tickets.map((t: { key: string }) => t.key), ["DEMO-1", "DEMO-3"], "a taken ticket leaves the backlog");
  });

  it("refuses a ticket that is not waiting in the backlog, and changes nothing", async () => {
    await floor.signIn("op");
    const before = readFileSync(join(root, "kanban.md"), "utf8");
    for (const key of ["DEMO-1", "DEMO-2", "NOPE-9"]) {
      const r = await post({ key });
      assert.equal(r.status, 404, key);
      assert.equal(JSON.parse(r.body).failure_mode, "control.not_in_backlog");
    }
    assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), before);
  });

  it("still adds new typed work through the same action", async () => {
    await floor.signIn("op");
    const r = await post({ title: "Pull with pagination" });
    assert.equal(r.status, 202);
    assert.equal(JSON.parse(r.body).outcome, "added");
  });
});

describe("taking a ticket from a networked tracker (Jira through the adapter)", () => {
  const FAKE_BIN = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");

  it("assigns it to the factory's account, moves it to the active state and records the intake; says why when not set up", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-backlog-jira-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
      const log = join(root, "requests.log");
      const routes = join(root, "routes.json");
      writeFileSync(log, "");
      writeFileSync(routes, JSON.stringify([
        { match: "POST /search/jql", body: { issues: [{ key: "KT-20", fields: { summary: "Add search", description: null, status: { name: "Backlog" }, labels: [], priority: null, updated: null, issuelinks: [] } }] } },
        { match: "PUT /issue/KT-20/assignee", status: 204, body: "" },
        { match: "GET /issue/KT-20/transitions", body: { transitions: [{ id: "31", name: "Ready", to: { name: "Ready" } }] } },
        { match: "POST /issue/KT-20/transitions", status: 204, body: "" },
      ]));
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_CURL_ROUTES: routes, JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "stub" };
      const tracker = { kind: "jira", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready", assignee: "acc-bot", projectKey: "KAN", env };
      const listed = await listBacklog(root, tracker);
      assert.deepEqual(listed.kind === "ok" ? listed.tickets.map((t) => t.key) : listed, ["KT-20"]);
      const jqlOf = (): string => JSON.parse(readFileSync(log, "utf8").trim().split("\n").filter((l) => l.includes("/search/jql")).at(-1)!.split("\t")[1]!).jql as string;
      assert.doesNotMatch(jqlOf(), /assignee/, "a ticket in a backlog state is offered whoever the tracker assigned it to");
      await listBacklog(root, { ...tracker, backlogStates: ["Ready"] });
      assert.match(jqlOf(), /assignee != "acc-bot"/, "where a backlog state is also active, the factory's own tickets are held");
      assert.equal(await takeIntoFactory(root, OP, "KT-20", tracker), "KT-20");
      const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => { const [url, , method] = l.split("\t"); return `${method} ${url!.replace("https://jira.example.test/rest/api/3", "")}`; });
      assert.ok(calls.includes("PUT /issue/KT-20/assignee") && calls.some((c) => c.startsWith("POST /issue/KT-20/transitions")), calls.join("\n"));
      assert.equal(projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units["KT-20"]?.state, "queued");
      const unset = await listBacklog(root, { ...tracker, assignee: undefined as unknown as string });
      assert.equal(unset.kind, "not_set_up");
      await assert.rejects(takeIntoFactory(root, OP, "KT-20", { ...tracker, backlogStates: [] }), (e: unknown) => e instanceof BacklogError && e.failure_mode === "control.not_set_up");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ADR-097: a ticket past the page the tracker listed was refused as not waiting.
  it("takes a ticket past the listed page by its key, and still refuses one that is not waiting", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-backlog-deep-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: github\n  git_host: none\n");
      const log = join(root, "requests.log");
      const routes = join(root, "routes.json");
      writeFileSync(log, "");
      writeFileSync(routes, JSON.stringify([
        { match: "issue list", body: [] },
        { match: "issue view 150", body: { number: 150, title: "Deep in the list", body: "", state: "OPEN", labels: [], assignees: [], url: "https://github.com/o/r/issues/150" } },
        { match: "issue view 151", body: { number: 151, title: "Closed", body: "", state: "CLOSED", labels: [], assignees: [], url: null } },
        { match: "issue edit", body: "" },
        { match: "issue reopen", body: "" },
      ]));
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_GH_ROUTES: routes, GH_REPO: "o/r" };
      // GitHub takes an issue by its label: no account is set (ADR-100).
      const tracker = { kind: "github", kanbanPath: "kanban.md", backlogStates: ["open"], activeState: "open", env };
      assert.equal((await listBacklog(root, tracker)).kind, "ok", "no account is not \"not set up\" on GitHub");
      assert.equal(await takeIntoFactory(root, OP, "150", tracker), "150");
      assert.ok(readFileSync(log, "utf8").includes("issue edit 150 --repo o/r --add-label terafactory"));
      assert.equal(projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units["150"]?.state, "queued");
      await assert.rejects(takeIntoFactory(root, OP, "151", tracker), (e: unknown) => e instanceof BacklogError && e.failure_mode === "control.not_in_backlog");
      // GitHub issues have no states to choose: an empty backlog_states is not "not set up" there.
      assert.equal((await listBacklog(root, { ...tracker, backlogStates: [] })).kind, "ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
