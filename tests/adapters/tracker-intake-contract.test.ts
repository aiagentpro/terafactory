// Floor intake operations (FR-INTAKE-02): every shipped
// networked tracker answers `tera_tracker_list_available` with output that
// validates against contracts/tracker-available.schema.yaml, asks the
// provider for unheld tickets in the backlog states, and `tera_tracker_assign`
// gives a ticket to terafactory's account; `none` is not_configured. The real
// adapter scripts run; only the transport (curl / gh) is a fake on PATH.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const validate = compileContract(buildAjv(), "tracker-available.schema.yaml");
const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "fake-bin");

let dir: string;
let log: string;
let response: string;

async function call(impl: string, fn: string, args: readonly string[], payload: unknown, extra: NodeJS.ProcessEnv = {}) {
  writeFileSync(response, typeof payload === "string" ? payload : JSON.stringify(payload));
  writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`,
    FAKE_LOG: log,
    FAKE_CURL_RESPONSE: response,
    FAKE_GH_RESPONSE: response,
    JIRA_BASE_URL: "https://jira.example.test",
    JIRA_USER_EMAIL: "bot@example.test",
    JIRA_API_TOKEN: "stub",
    LINEAR_API_KEY: "stub",
    TERA_TRACE_ID: "00000000-0000-4000-8000-000000000051",
    ...extra,
  };
  const result = await callAdapter({ category: "tracker", impl, fn, args: [...args], repoRoot: dir, env });
  return { parsed: result.parsed as Record<string, unknown>, requests: readFileSync(log, "utf8").trim().split("\n").filter((l) => l.length > 0) };
}

const JIRA = { issues: [{ key: "KT-20", fields: { summary: "Add search", description: null, status: { name: "Backlog" }, labels: [], priority: { id: "3" }, updated: null, issuelinks: [] } }] };
const LINEAR = { data: { issues: { nodes: [{ identifier: "ENG-9", title: "Add search", description: "", url: null, priority: 0, updatedAt: null, state: { name: "Backlog" }, labels: { nodes: [] }, inverseRelations: { nodes: [] } }] } } };
const GITHUB = [{ number: 51, title: "Add search", body: "", state: "OPEN", labels: [], url: "https://github.com/o/r/issues/51", updatedAt: null, assignees: [] }];

describe("tera_tracker_list_available / tera_tracker_assign — contract suite (KT-131, KT-132)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-tracker-intake-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    response = join(dir, "response.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("jira: asks for open non-epic tickets in the backlog statuses that the factory does not hold, quoting safely", async () => {
    const { parsed, requests } = await call("jira", "tera_tracker_list_available", ["KAN", 'Backlog,To "Do', "acc-bot"], JIRA);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    assert.deepEqual((parsed["issues"] as { key: string }[]).map((i) => i.key), ["KT-20"]);
    assert.deepEqual(parsed["states"], ["Backlog", 'To "Do']);
    const jql = JSON.parse(requests.find((r) => r.includes("/search/jql"))!.split("\t")[1]!).jql as string;
    assert.equal(jql, 'project = "KAN" AND statusCategory != Done AND issuetype != Epic AND status in ("Backlog", "To \\"Do") AND (assignee is EMPTY OR assignee != "acc-bot") ORDER BY priority DESC, created ASC');
  });

  it("jira: with no account to exclude it offers every open ticket in the backlog statuses, whoever holds it", async () => {
    const { requests } = await call("jira", "tera_tracker_list_available", ["KAN", "Backlog", ""], JIRA);
    const jql = JSON.parse(requests.find((r) => r.includes("/search/jql"))!.split("\t")[1]!).jql as string;
    assert.equal(jql, 'project = "KAN" AND statusCategory != Done AND issuetype != Epic AND status in ("Backlog") ORDER BY priority DESC, created ASC');
  });

  it("jira: assign puts the account id on the ticket", async () => {
    const { parsed, requests } = await call("jira", "tera_tracker_assign", ["KT-20", "acc-bot"], "");
    assert.deepEqual(parsed, { ok: true, operation: "assign", issue_key: "KT-20", assignee: "acc-bot" });
    const [url, body, method] = requests[0]!.split("\t");
    assert.deepEqual([url, JSON.parse(body!), method], ["https://jira.example.test/rest/api/3/issue/KT-20/assignee", { accountId: "acc-bot" }, "PUT"]);
  });

  it("linear: asks for unassigned issues in the backlog states", async () => {
    const { parsed, requests } = await call("linear", "tera_tracker_list_available", ["", "Backlog,Todo", "bot@example.test"], LINEAR);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    const request = JSON.parse(requests[0]!.split("\t")[1]!);
    assert.deepEqual(request.variables, { s: ["Backlog", "Todo"] });
    assert.match(request.query, /assignee: \{ null: true \}/);
  });

  it("github: a workflow state name (Ready, Backlog) moves nothing and is not refused; open and closed still reopen and close", async () => {
    const ready = await call("github", "tera_tracker_transition", ["51", "Ready"], "", { GH_REPO: "o/r" });
    assert.deepEqual(ready.parsed, { ok: true, operation: "transition", issue_key: "51", to: "Ready" });
    assert.deepEqual(ready.requests, [], "no label is added: GitHub issues have no such state");
    const closed = await call("github", "tera_tracker_transition", ["51", "Done"], "", { GH_REPO: "o/r" });
    assert.match(closed.requests[0] ?? "", /^issue close 51 --repo o\/r/);
  });

  it("github: lists open issues but those with the factory's label, a person's assigned one among them, and sends by label (ADR-097, ADR-100)", async () => {
    const issues = [...GITHUB, { ...GITHUB[0]!, number: 52, assignees: [{ login: "alice" }] }, { ...GITHUB[0]!, number: 53, labels: [{ name: "terafactory" }] }];
    const listed = await call("github", "tera_tracker_list_available", ["", "", ""], issues, { GH_REPO: "o/r" });
    assert.ok(validate(listed.parsed), JSON.stringify(validate.errors));
    assert.match(listed.requests[0]!, /^issue list --repo o\/r --state open --limit 100 --json /);
    assert.deepEqual((listed.parsed["issues"] as { key: string; assignees: string[] }[]).map((i) => [i.key, i.assignees]), [["51", []], ["52", ["alice"]]]);
    const assigned = await call("github", "tera_tracker_assign", ["51", ""], "", { GH_REPO: "o/r" });
    assert.deepEqual(assigned.parsed, { ok: true, operation: "assign", issue_key: "51", assignee: "label:terafactory" });
    assert.deepEqual(assigned.requests, ["issue edit 51 --repo o/r --add-label terafactory"]);
  });

  // QA (2026-10-17): a repository sees the label the first time an issue is sent.
  it("github: creates the factory's label when the repository has none, then adds it", async () => {
    const routes = join(dir, "routes.json");
    const marker = join(dir, "label-made");
    rmSync(marker, { force: true });
    writeFileSync(routes, JSON.stringify([{ match: "label create", body: "" }, { match: "issue edit", body: "" }]));
    const assigned = await call("github", "tera_tracker_assign", ["51", ""], "", { GH_REPO: "o/r", FAKE_GH_ROUTES: routes, FAKE_GH_FAIL_UNTIL: marker, FAKE_GH_FAIL_MESSAGE: "failed to update https://github.com/o/r/issues/51: 'terafactory' not found" });
    assert.deepEqual(assigned.parsed, { ok: true, operation: "assign", issue_key: "51", assignee: "label:terafactory" });
    assert.deepEqual(assigned.requests, [
      "issue edit 51 --repo o/r --add-label terafactory",
      "label create terafactory --repo o/r --color 5319e7 --description Sent to terafactory: the factory builds this issue --force",
      "issue edit 51 --repo o/r --add-label terafactory",
    ]);
  });

  it("fails typed — never a partial list — on a provider error", async () => {
    const jira = await call("jira", "tera_tracker_list_available", ["KAN", "Backlog", ""], "Unauthorized", { FAKE_CURL_STATUS: "401" });
    assert.deepEqual([jira.parsed["ok"], jira.parsed["reason"]], [false, "jira_search_failed"]);
    const assign = await call("jira", "tera_tracker_assign", ["KT-20", "acc-bot"], "Forbidden", { FAKE_CURL_STATUS: "403" });
    assert.deepEqual([assign.parsed["ok"], assign.parsed["reason"]], [false, "jira_assign_failed"]);
  });

  it("none: not_configured — the floor moves kanban.md cards itself", async () => {
    for (const fn of ["tera_tracker_list_available", "tera_tracker_assign"]) {
      const { parsed } = await call("none", fn, ["x", "y", "z"], "");
      assert.deepEqual([parsed["ok"], parsed["reason"]], [false, "not_configured"]);
    }
  });
  it("linear and github: a Bug label is a defect, the project is the epic, the cycle or milestone the sprint (KT-496)", async () => {
    const node = (id: string, extra: Record<string, unknown>) => ({ identifier: id, title: id, description: "", url: null, priority: 0, updatedAt: null, state: { name: "Backlog" }, labels: { nodes: [] }, inverseRelations: { nodes: [] }, ...extra });
    const lin = await call("linear", "tera_tracker_list_available", ["", "Backlog", ""], { data: { issues: { nodes: [
      node("ENG-1", { labels: { nodes: [{ name: "Bug" }] }, project: { id: "p1", name: "Search", url: "https://linear.app/x/project/p1" }, cycle: { id: "c1", number: 4, name: null, startsAt: "2000-01-01T00:00:00Z", endsAt: "2999-01-01T00:00:00Z" } }),
      node("ENG-2", { parent: { identifier: "ENG-1" }, cycle: { id: "c2", number: 5, name: "Next", startsAt: "2999-01-01T00:00:00Z", endsAt: "2999-02-01T00:00:00Z" } }),
    ] } } });
    assert.ok(validate(lin.parsed), JSON.stringify(validate.errors));
    const [a, b] = lin.parsed["issues"] as Record<string, unknown>[];
    assert.deepEqual([a!["type"], a!["epic"], a!["sprint"]], [{ kind: "bug", name: "Bug" }, { key: "p1", title: "Search", url: "https://linear.app/x/project/p1" }, { id: "c1", name: "Cycle 4", state: "active" }]);
    assert.deepEqual([b!["type"], b!["epic"], b!["sprint"]], [{ kind: "subtask", name: "Sub-issue" }, undefined, { id: "c2", name: "Next", state: "future" }]);
    assert.match(JSON.parse(lin.requests[0]!.split("\t")[1]!).query, /project \{ id name url \} cycle \{ id number name startsAt endsAt \}/);
    const gh = await call("github", "tera_tracker_list_available", ["", "", ""], [
      { number: 7, title: "Crash", body: "", state: "OPEN", labels: [{ name: "bug" }], url: null, updatedAt: null, assignees: [], milestone: { number: 3, title: "v1.2", dueOn: "2999-01-01T00:00:00Z" } },
      { number: 8, title: "Old", body: "", state: "OPEN", labels: [], url: null, updatedAt: null, assignees: [], milestone: { number: 1, title: "v1.0", dueOn: "2000-01-01T00:00:00Z" } },
    ], { GH_REPO: "o/r" });
    assert.ok(validate(gh.parsed), JSON.stringify(validate.errors));
    const [c, d] = gh.parsed["issues"] as Record<string, unknown>[];
    assert.deepEqual([c!["type"], c!["sprint"]], [{ kind: "bug", name: "Bug" }, { id: "3", name: "v1.2", state: "active" }]);
    assert.deepEqual([d!["type"], d!["sprint"]], [{ kind: "task", name: "Issue" }, { id: "1", name: "v1.0", state: "closed" }]);
    assert.match(gh.requests[0]!, /assignees,milestone/);
  });
});
