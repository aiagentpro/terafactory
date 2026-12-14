// Tracker adapter contract suite for intake (W8-INTAKE-002, FR-INTAKE-02):
// every shipped tracker adapter's `tera_tracker_list_assigned` answers with
// output that validates against contracts/tracker-assigned.schema.yaml,
// normalizes the provider payload the same way, asks the provider for the
// right thing, and fails with a typed ok:false. The real adapter scripts
// run; only the transport (curl / gh) is a fake on PATH.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";
import { statedCriteria } from "../../cli/src/loop/ticket-criteria.ts";

const validate = compileContract(buildAjv(), "tracker-assigned.schema.yaml");
const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "fake-bin");

let dir: string;
let log: string;
let response: string;

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`,
    FAKE_LOG: log,
    FAKE_CURL_RESPONSE: response,
    FAKE_GH_RESPONSE: response,
    JIRA_BASE_URL: "https://jira.example.test",
    JIRA_USER_EMAIL: "bot@example.test",
    JIRA_API_TOKEN: "stub",
    LINEAR_API_KEY: "stub",
    TERA_TRACE_ID: "00000000-0000-4000-8000-000000000050",
    ...extra,
  };
}

async function listAssigned(impl: string, payload: unknown, extra: NodeJS.ProcessEnv = {}, assignee = "tera-bot", projectKey?: string) {
  writeFileSync(response, typeof payload === "string" ? payload : JSON.stringify(payload));
  writeFileSync(log, "");
  const result = await callAdapter({ category: "tracker", impl, fn: "tera_tracker_list_assigned", args: projectKey ? [assignee, projectKey] : [assignee], repoRoot: dir, env: env(extra) });
  return { result, requests: readFileSync(log, "utf8").trim().split("\n").filter((l) => l.length > 0) };
}

function valid(parsed: unknown): void {
  assert.ok(validate(parsed), JSON.stringify(validate.errors));
}

const JIRA_PAYLOAD = {
  issues: [
    {
      key: "KT-12",
      fields: {
        summary: "Add a health endpoint",
        description: { type: "doc", content: [
          { type: "paragraph", content: [{ type: "text", text: "Expose GET /health." }] },
          { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "Acceptance criteria" }] },
          { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "GET /health answers 200" }] }] }] },
          { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "References" }] },
          { type: "paragraph", content: [{ type: "text", text: "Spec: specs/health.md" }] },
        ] },
        status: { name: "To Do" },
        labels: ["Backend"],
        priority: { id: "2" },
        updated: "2026-09-26T10:00:00.000+0000",
        issuelinks: [
          { type: { inward: "is blocked by" }, inwardIssue: { key: "KT-7", fields: { status: { name: "Done" } } } },
          // ADR-097: a workflow's own finished status, done by its category.
          { type: { inward: "is blocked by" }, inwardIssue: { key: "KT-8", fields: { status: { name: "Won't Do", statusCategory: { key: "done" } } } } },
          { type: { inward: "relates to" }, inwardIssue: { key: "KT-9" } },
        ],
        reporter: { accountId: "acc-1", emailAddress: "priya@example.test" },
      },
    },
    { key: "KT-13", fields: { summary: "No description", description: null, status: { name: "In Progress" }, labels: [], priority: null, updated: null, issuelinks: [] } },
  ],
};

const LINEAR_PAYLOAD = {
  data: {
    issues: {
      nodes: [
        {
          identifier: "ENG-7",
          title: "Merge offline edit logs",
          description: "Two devices, one list.",
          url: "https://linear.app/x/issue/ENG-7",
          priority: 2,
          updatedAt: "2026-09-26T10:00:00.000Z",
          state: { name: "Todo" },
          creator: { email: "sam@example.test" },
          labels: { nodes: [{ name: "sync" }] },
          inverseRelations: { nodes: [{ type: "blocks", issue: { identifier: "ENG-3", state: { name: "In Progress", type: "started" } } }, { type: "blocks", issue: { identifier: "ENG-5", state: { name: "Duplicate", type: "canceled" } } }, { type: "related", issue: { identifier: "ENG-4" } }] },
        },
        { identifier: "ENG-8", title: "No priority", description: "", url: null, priority: 0, updatedAt: null, state: { name: "Backlog" }, labels: { nodes: [] }, inverseRelations: { nodes: [] } },
      ],
    },
  },
};

const GITHUB_PAYLOAD = [
  { number: 42, title: "Fix login redirect", body: "Steps to reproduce…", state: "OPEN", labels: [{ name: "bug" }, { name: "terafactory" }], url: "https://github.com/o/r/issues/42", updatedAt: "2026-09-26T10:00:00Z", author: { login: "priya" }, assignees: [{ login: "eng-b" }, { login: "eng-a" }] },
  { number: 43, title: "Empty body", body: "", state: "OPEN", labels: [{ name: "terafactory" }], url: "https://github.com/o/r/issues/43", updatedAt: null },
];

describe("tera_tracker_list_assigned — contract suite (FR-INTAKE-02)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-tracker-contract-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    response = join(dir, "response.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("jira: asks for open tickets assigned to the account, normalizes description, priority and blockers with their status", async () => {
    const { result, requests } = await listAssigned("jira", JIRA_PAYLOAD);
    valid(result.parsed);
    const out = result.parsed as { issues: Record<string, unknown>[] };
    assert.deepEqual(out.issues[0], {
      key: "KT-12",
      title: "Add a health endpoint",
      description: "Expose GET /health.\n### Acceptance criteria\n- GET /health answers 200\n\n### References\nSpec: specs/health.md",
      state: "To Do",
      labels: ["Backend"],
      url: "https://jira.example.test/browse/KT-12",
      priority: 2,
      updated_at: "2026-09-26T10:00:00.000+0000",
      blocked_by: ["KT-7", "KT-8"],
      blocker_states: { "KT-7": "Done", "KT-8": "Won't Do" },
      blocker_done: ["KT-8"],
      reporter: "priya@example.test",
      assignees: [],
    });
    assert.equal(out.issues[1]!["description"], null);
    // Jira's headings and list items survive, so the ticket's own criteria end where its next section begins (AW-14).
    assert.deepEqual(statedCriteria(out.issues[0]!["description"] as string), ["GET /health answers 200"]);
    assert.equal(out.issues[1]!["reporter"], null, "a ticket without a reporter records none");
    assert.equal(requests.length, 1);
    const [url, body] = requests[0]!.split("\t");
    assert.equal(url, "https://jira.example.test/rest/api/3/search/jql");
    assert.match(JSON.parse(body!).jql, /^assignee = "tera-bot" AND statusCategory != Done ORDER BY/);
    assert.ok(JSON.parse(body!).fields.includes("reporter"));
  });

  it("jira: an assignee with quotes cannot break out of the JQL string", async () => {
    const { requests } = await listAssigned("jira", { issues: [] }, {}, 'x" OR project = "SECRET');
    assert.match(JSON.parse(requests[0]!.split("\t")[1]!).jql, /^assignee = "x\\" OR project = \\"SECRET" AND/);
  });

  it("linear: asks for non-completed issues assigned to the account, maps blocks relations and priority 0 to null", async () => {
    const { result, requests } = await listAssigned("linear", LINEAR_PAYLOAD);
    valid(result.parsed);
    const out = result.parsed as { issues: Record<string, unknown>[] };
    assert.deepEqual(out.issues[0], {
      key: "ENG-7",
      title: "Merge offline edit logs",
      description: "Two devices, one list.",
      state: "Todo",
      labels: ["sync"],
      url: "https://linear.app/x/issue/ENG-7",
      priority: 2,
      updated_at: "2026-09-26T10:00:00.000Z",
      blocked_by: ["ENG-3", "ENG-5"],
      blocker_states: { "ENG-3": "In Progress", "ENG-5": "Duplicate" },
      blocker_done: ["ENG-5"],
      reporter: "sam@example.test",
      assignees: [],
      type: { kind: "task", name: "Issue" },
    });
    assert.equal(out.issues[1]!["priority"], null);
    assert.equal(out.issues[1]!["description"], null);
    const request = JSON.parse(requests[0]!.split("\t")[1]!);
    assert.deepEqual(request.variables, { a: "tera-bot" });
    assert.match(request.query, /nin: \["completed", "canceled"\]/);
  });

  it("jira and linear: an account shared by several projects asks only for this project's tickets (KT-357)", async () => {
    const jira = await listAssigned("jira", { issues: [] }, {}, "tera-bot", "ACQA");
    assert.match(JSON.parse(jira.requests[0]!.split("\t")[1]!).jql, /^project = "ACQA" AND assignee = "tera-bot" AND statusCategory != Done ORDER BY/);
    const linear = await listAssigned("linear", LINEAR_PAYLOAD, {}, "tera-bot", "ENG");
    valid(linear.result.parsed);
    const request = JSON.parse(linear.requests[0]!.split("\t")[1]!);
    assert.deepEqual(request.variables, { a: "tera-bot", t: "ENG" });
    assert.match(request.query, /^query\(\$a: String!, \$t: String!\)/);
    assert.match(request.query, /state: \{ type: \{ nin: \["completed", "canceled"\] \} \}, team: \{ key: \{ eq: \$t \} \} \}/);
    const unscoped = JSON.parse((await listAssigned("linear", LINEAR_PAYLOAD)).requests[0]!.split("\t")[1]!);
    assert.doesNotMatch(unscoped.query, /team:/, "no key, no team filter");
  });

  it("github: lists the open issues carrying the factory's label, and everyone assigned is a person (ADR-100)", async () => {
    const { result, requests } = await listAssigned("github", GITHUB_PAYLOAD, { GH_REPO: "o/r" }, "");
    valid(result.parsed);
    const out = result.parsed as { issues: Record<string, unknown>[] };
    assert.deepEqual(out.issues[0], {
      key: "42",
      title: "Fix login redirect",
      description: "Steps to reproduce…",
      state: "open",
      labels: ["bug", "terafactory"],
      url: "https://github.com/o/r/issues/42",
      priority: null,
      updated_at: "2026-09-26T10:00:00Z",
      blocked_by: [],
      reporter: "priya",
      assignees: ["eng-a", "eng-b"],
      type: { kind: "bug", name: "Bug" },
    });
    assert.deepEqual(out.issues[1]!["assignees"], []);
    assert.equal((result.parsed as { assignee: string }).assignee, "label:terafactory");
    assert.match(requests[0]!, /author,assignees/);
    assert.match(requests[0]!, /^issue list --repo o\/r --label terafactory --state open --limit 100 --json /);
  });

  it("is repeatable: the same provider state yields identical normalized output", async () => {
    for (const [impl, payload] of [
      ["jira", JIRA_PAYLOAD],
      ["linear", LINEAR_PAYLOAD],
      ["github", GITHUB_PAYLOAD],
    ] as const) {
      const a = await listAssigned(impl, payload);
      const b = await listAssigned(impl, payload);
      assert.deepEqual(b.result.parsed, a.result.parsed, impl);
    }
  });

  it("fails with a typed ok:false — never a partial list — on a provider error, with parseable multi-line detail", async () => {
    const jira = await listAssigned("jira", "Unauthorized", { FAKE_CURL_STATUS: "401" });
    assert.equal((jira.result.parsed as { ok: boolean; reason: string }).reason, "jira_search_failed");
    const linear = await listAssigned("linear", "", { FAKE_CURL_STATUS: "401" });
    assert.equal((linear.result.parsed as { ok: boolean }).ok, false);
    const github = await listAssigned("github", "[]", { FAKE_GH_FAIL: "1" });
    const gh = github.result.parsed as { ok: boolean; reason: string; detail: string };
    assert.equal(gh.reason, "gh_issue_list_failed");
    assert.match(gh.detail, /Bad credentials\nplease run gh auth login/);
  });

  it("fails fast with env_not_set when a credential is missing", async () => {
    const { result, requests } = await listAssigned("jira", JIRA_PAYLOAD, { JIRA_API_TOKEN: "" });
    assert.deepEqual(result.parsed, { ok: false, reason: "env_not_set", var: "JIRA_API_TOKEN", operation: "list_assigned" });
    assert.deepEqual(requests, [], "no request is made without credentials");
  });

  it("none: not_configured — the account-free intake path is kanban.md", async () => {
    const { result } = await listAssigned("none", "{}");
    assert.deepEqual(result.parsed, { ok: false, reason: "not_configured", operation: "list_assigned" });
  });

  it("custom: a project-owned adapters/tracker/custom.sh answers the same contract", async () => {
    const customDir = join(dir, "adapters", "tracker");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(
      join(customDir, "custom.sh"),
      `#!/usr/bin/env bash\nset -euo pipefail\ntera_tracker_list_assigned() { printf '{"ok":true,"operation":"list_assigned","assignee":"%s","issues":[{"key":"OPS-1","title":"Rotate certs","description":null,"state":"Ready","labels":[],"url":null,"priority":1,"updated_at":null,"blocked_by":[]}]}\\n' "$1"; }\n"$@"\n`,
    );
    const { result } = await listAssigned("custom", "{}");
    valid(result.parsed);
    assert.equal((result.parsed as { issues: { key: string }[] }).issues[0]!.key, "OPS-1");
    assert.ok(existsSync(join(customDir, "custom.sh")));
  });
});

const STATUS_BODY = "terafactory status · KT-12\n\nStation: Building\nRun `r1` · unit `KT-12` · event `e1`\n\n```json\n{\"schema_version\": 1}\n```";

async function upsert(impl: string, routes: unknown, routeVar: "FAKE_CURL_ROUTES" | "FAKE_GH_ROUTES", extra: NodeJS.ProcessEnv = {}) {
  const routesFile = join(dir, "routes.json");
  writeFileSync(routesFile, JSON.stringify(routes));
  writeFileSync(log, "");
  const result = await callAdapter({ category: "tracker", impl, fn: "tera_tracker_upsert_status", args: ["KT-12", STATUS_BODY], repoRoot: dir, env: env({ [routeVar]: routesFile, ...extra }) });
  const requests = readFileSync(log, "utf8").trim().split("\n").filter((l) => l.length > 0);
  return { parsed: result.parsed as Record<string, unknown>, requests };
}

describe("tera_tracker_upsert_status — one status comment per ticket (FR-INTAKE-03)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-tracker-upsert-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    response = join(dir, "response.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("jira: creates the status comment (as ADF with a code block) when none exists", async () => {
    const { parsed, requests } = await upsert("jira", [
      { match: "GET /issue/KT-12/comment", body: { comments: [{ id: "900", body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "a human comment" }] }] } }] } },
      { match: "POST /issue/KT-12/comment", status: 201, body: { id: "901" } },
    ], "FAKE_CURL_ROUTES");
    assert.deepEqual(parsed, { ok: true, operation: "upsert_status", issue_key: "KT-12", comment_id: "901", created: true });
    const post = requests.find((r) => r.endsWith("\tPOST"))!;
    const adf = JSON.parse(post.split("\t")[1]!).body;
    assert.equal(adf.content[0].content[0].text, "terafactory status · KT-12");
    assert.deepEqual(adf.content.at(-1), { type: "codeBlock", attrs: { language: "json" }, content: [{ type: "text", text: '{"schema_version": 1}' }] });
  });

  it("jira: edits the existing status comment instead of adding another", async () => {
    const { parsed, requests } = await upsert("jira", [
      { match: "GET /issue/KT-12/comment", body: { comments: [{ id: "777", body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "terafactory status · KT-12" }] }] } }] } },
      { match: "PUT /issue/KT-12/comment/777", body: { id: "777" } },
    ], "FAKE_CURL_ROUTES");
    assert.deepEqual(parsed, { ok: true, operation: "upsert_status", issue_key: "KT-12", comment_id: "777", created: false });
    assert.equal(requests.filter((r) => r.endsWith("\tPOST")).length, 0);
  });

  it("linear: creates, or updates the comment whose body starts with the marker", async () => {
    const lookup = (nodes: unknown[]) => ({ match: "POST api.linear.app", data: "comments(first: 100)", body: { data: { issue: { id: "uuid-1", comments: { nodes } } } } });
    const create = await upsert("linear", [lookup([]), { match: "POST api.linear.app", data: "commentCreate", body: { data: { commentCreate: { success: true, comment: { id: "c-1" } } } } }], "FAKE_CURL_ROUTES");
    assert.deepEqual(create.parsed, { ok: true, operation: "upsert_status", issue_key: "KT-12", comment_id: "c-1", created: true });
    assert.deepEqual(JSON.parse(create.requests[1]!.split("\t")[1]!).variables, { issueId: "uuid-1", body: STATUS_BODY });

    const update = await upsert("linear", [lookup([{ id: "c-9", body: "terafactory status · KT-12\nold" }]), { match: "POST api.linear.app", data: "commentUpdate", body: { data: { commentUpdate: { success: true, comment: { id: "c-9" } } } } }], "FAKE_CURL_ROUTES");
    assert.deepEqual(update.parsed, { ok: true, operation: "upsert_status", issue_key: "KT-12", comment_id: "c-9", created: false });
  });

  it("github: creates the status comment, or PATCHes the existing one", async () => {
    const created = await upsert("github", [
      { match: "api --paginate repos/o/r/issues/KT-12/comments", body: [{ id: 1, body: "a human comment" }] },
      { match: "api -X POST repos/o/r/issues/KT-12/comments", body: { id: 55 } },
    ], "FAKE_GH_ROUTES", { GH_REPO: "o/r" });
    assert.deepEqual(created.parsed, { ok: true, operation: "upsert_status", issue_key: "KT-12", comment_id: "55", created: true });

    const updated = await upsert("github", [
      { match: "api --paginate repos/o/r/issues/KT-12/comments", body: [{ id: 44, body: "terafactory status · KT-12\nold" }] },
      { match: "api -X PATCH repos/o/r/issues/comments/44", body: { id: 44 } },
    ], "FAKE_GH_ROUTES", { GH_REPO: "o/r" });
    assert.deepEqual(updated.parsed, { ok: true, operation: "upsert_status", issue_key: "KT-12", comment_id: "44", created: false });
    assert.ok(updated.requests.some((r) => r.startsWith("api -X PATCH repos/o/r/issues/comments/44 -f body=terafactory status")));
  });

  it("fails typed when the tracker refuses the write", async () => {
    const { parsed } = await upsert("jira", [
      { match: "GET /issue/KT-12/comment", body: { comments: [] } },
      { match: "POST /issue/KT-12/comment", status: 403, body: { errorMessages: ["forbidden"] } },
    ], "FAKE_CURL_ROUTES");
    assert.equal(parsed["ok"], false);
    assert.equal(parsed["reason"], "jira_comment_create_failed");
  });
});

