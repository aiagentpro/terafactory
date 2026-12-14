// Tracker adapter contract suite for replies (ADR-093): every
// shipped tracker adapter's `tera_tracker_list_comments` answers a ticket's
// comments oldest first with plain-text bodies, validating against
// contracts/tracker-comments.schema.yaml; `tera_tracker_add_comment` answers
// the posted comment's id, time and author, so a reply after it can be told
// from what came before; a provider error is a typed ok:false, never a
// partial list. The real adapter scripts run; only the transport (curl / gh)
// is a fake on PATH.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { listComments, TrackerReadError } from "../../cli/src/loop/shell-tracker.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const validate = compileContract(buildAjv(), "tracker-comments.schema.yaml");
const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "fake-bin");

let dir: string;
let log: string;

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`,
    FAKE_LOG: log,
    JIRA_BASE_URL: "https://jira.example.test",
    JIRA_USER_EMAIL: "bot@example.test",
    JIRA_API_TOKEN: "stub",
    LINEAR_API_KEY: "stub",
    GH_REPO: "o/r",
    TERA_TRACE_ID: "00000000-0000-4000-8000-000000000482",
    ...extra,
  };
}

async function call(impl: string, fn: string, args: string[], routes: unknown, routeVar: "FAKE_CURL_ROUTES" | "FAKE_GH_ROUTES", extra: NodeJS.ProcessEnv = {}) {
  const routesFile = join(dir, "routes.json");
  writeFileSync(routesFile, JSON.stringify(routes));
  writeFileSync(log, "");
  const result = await callAdapter({ category: "tracker", impl, fn, args, repoRoot: dir, env: env({ [routeVar]: routesFile, ...extra }) });
  return { parsed: result.parsed as Record<string, unknown>, requests: readFileSync(log, "utf8").trim().split("\n").filter((l) => l.length > 0) };
}

function valid(parsed: unknown): void {
  assert.ok(validate(parsed), `${JSON.stringify(parsed)}\n${JSON.stringify(validate.errors)}`);
}

const adf = (...paragraphs: string[]) => ({ type: "doc", version: 1, content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) });

describe("tera_tracker_list_comments — contract suite (KT-482)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-tracker-comments-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
    log = join(dir, "requests.log");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("jira: reads every page oldest first, flattens ADF to text and names the author by account id", async () => {
    const { parsed, requests } = await call("jira", "tera_tracker_list_comments", ["KT-12"], [
      { match: "GET /issue/KT-12/comment?orderBy=created&startAt=0&", body: { startAt: 0, total: 3, comments: [
        { id: "100", author: { accountId: "acc-bot", displayName: "terafactory" }, created: "2026-10-12T10:00:00.000+0000", body: adf("Needs an answer: The ticket can be read in ways that build different things", "1. CSV or email?") },
        { id: "101", author: { accountId: "acc-sam", displayName: "Sam Lee" }, created: "2026-10-12T10:05:00.000+0000", body: adf("A CSV download.") },
      ] } },
      { match: "GET /issue/KT-12/comment?orderBy=created&startAt=2&", body: { startAt: 2, total: 3, comments: [
        { id: "102", created: "2026-10-12T10:06:00.000+0000", body: null },
      ] } },
    ], "FAKE_CURL_ROUTES");
    valid(parsed);
    assert.deepEqual(parsed, {
      ok: true, schema_version: 1, operation: "list_comments", issue_key: "KT-12",
      comments: [
        { id: "100", author: "acc-bot", author_name: "terafactory", created_at: "2026-10-12T10:00:00.000+0000", body: "Needs an answer: The ticket can be read in ways that build different things\n1. CSV or email?" },
        { id: "101", author: "acc-sam", author_name: "Sam Lee", created_at: "2026-10-12T10:05:00.000+0000", body: "A CSV download." },
        { id: "102", author: null, author_name: null, created_at: "2026-10-12T10:06:00.000+0000", body: "" },
      ],
    });
    assert.deepEqual(requests.map((r) => r.split("\t")[0]), [
      "https://jira.example.test/rest/api/3/issue/KT-12/comment?orderBy=created&startAt=0&maxResults=100",
      "https://jira.example.test/rest/api/3/issue/KT-12/comment?orderBy=created&startAt=2&maxResults=100",
    ]);
  });

  it("jira: a page that fails is a typed ok:false, never the comments read before it", async () => {
    const { parsed } = await call("jira", "tera_tracker_list_comments", ["KT-12"], [
      { match: "GET /issue/KT-12/comment?orderBy=created&startAt=0&", body: { startAt: 0, total: 3, comments: [{ id: "100", author: { accountId: "a" }, created: "2026-10-12T10:00:00.000+0000", body: adf("x") }] } },
      { match: "GET /issue/KT-12/comment?orderBy=created&startAt=1&", status: 503, body: { errorMessages: ["unavailable"] } },
    ], "FAKE_CURL_ROUTES");
    assert.equal(parsed["ok"], false);
    assert.equal(parsed["reason"], "jira_comments_failed");
    assert.equal(parsed["operation"], "list_comments");
    assert.equal("comments" in parsed, false);
  });

  it("jira: fails fast with env_not_set when a credential is missing, asking nothing", async () => {
    const { parsed, requests } = await call("jira", "tera_tracker_list_comments", ["KT-12"], [], "FAKE_CURL_ROUTES", { JIRA_API_TOKEN: "" });
    assert.deepEqual(parsed, { ok: false, reason: "env_not_set", var: "JIRA_API_TOKEN", operation: "list_comments" });
    assert.deepEqual(requests, []);
  });

  it("github: reads every page gh prints back to back, oldest first, by login", async () => {
    const pages = '[{"id":2,"user":{"login":"sam"},"created_at":"2026-10-12T10:05:00Z","body":"A **CSV** download."}]\n[{"id":1,"user":{"login":"tera-bot"},"created_at":"2026-10-12T10:00:00Z","body":"Needs an answer: x"},{"id":3,"user":null,"created_at":"2026-10-12T10:06:00Z","body":null}]';
    const { parsed, requests } = await call("github", "tera_tracker_list_comments", ["42"], [{ match: "api --paginate repos/o/r/issues/42/comments?per_page=100", body: pages }], "FAKE_GH_ROUTES");
    valid(parsed);
    assert.deepEqual((parsed["comments"] as { id: string; author: string | null; body: string }[]).map((c) => [c.id, c.author, c.body]), [
      ["1", "tera-bot", "Needs an answer: x"],
      ["2", "sam", "A **CSV** download."],
      ["3", null, ""],
    ]);
    assert.equal(requests.length, 1);
  });

  it("github: a refusal is a typed ok:false with gh's words", async () => {
    const { parsed } = await call("github", "tera_tracker_list_comments", ["42"], [], "FAKE_GH_ROUTES", { FAKE_GH_FAIL: "1" });
    assert.equal(parsed["reason"], "gh_comments_failed");
    assert.match(String(parsed["detail"]), /Bad credentials/);
  });

  it("linear: names the author by email, sorts oldest first and says when the thread is longer than a page", async () => {
    const { parsed, requests } = await call("linear", "tera_tracker_list_comments", ["ENG-7"], [{ match: "POST api.linear.app", body: { data: { issue: { comments: { pageInfo: { hasNextPage: true }, nodes: [
      { id: "c-2", body: "A CSV download.", createdAt: "2026-10-12T10:05:00.000Z", user: { email: "sam@example.test", name: "Sam" } },
      { id: "c-1", body: "Needs an answer: x", createdAt: "2026-10-12T10:00:00.000Z", user: { email: "bot@example.test", name: "terafactory" } },
      { id: "c-3", body: "from an integration", createdAt: "2026-10-12T10:06:00.000Z", user: null },
    ] } } } } }], "FAKE_CURL_ROUTES");
    valid(parsed);
    assert.equal(parsed["truncated"], true);
    assert.deepEqual((parsed["comments"] as { id: string; author: string | null; author_name: string | null }[]).map((c) => [c.id, c.author, c.author_name]), [["c-1", "bot@example.test", "terafactory"], ["c-2", "sam@example.test", "Sam"], ["c-3", null, null]]);
    assert.deepEqual(JSON.parse(requests[0]!.split("\t")[1]!).variables, { id: "ENG-7", n: 250 });
  });

  it("linear: an unknown issue and a GraphQL error are typed ok:false", async () => {
    const missing = await call("linear", "tera_tracker_list_comments", ["ENG-404"], [{ match: "POST api.linear.app", body: { data: { issue: null } } }], "FAKE_CURL_ROUTES");
    assert.deepEqual(missing.parsed, { ok: false, reason: "issue_not_found", issue: "ENG-404", operation: "list_comments" });
    const refused = await call("linear", "tera_tracker_list_comments", ["ENG-7"], [{ match: "POST api.linear.app", body: { errors: [{ message: "Authentication required" }] } }], "FAKE_CURL_ROUTES");
    assert.equal(refused.parsed["reason"], "linear_comments_failed");
    const unset = await call("linear", "tera_tracker_list_comments", ["ENG-7"], [], "FAKE_CURL_ROUTES", { LINEAR_API_KEY: "" });
    assert.deepEqual(unset.parsed, { ok: false, reason: "env_not_set", var: "LINEAR_API_KEY", operation: "list_comments" });
  });

  it("none: lists what add_comment wrote, the factory's as terafactory and a person's under their name, oldest first", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-tracker-comments-none-"));
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
      const none = (fn: string, args: string[]) => callAdapter({ category: "tracker", impl: "none", fn, args, repoRoot: root, env: env() }).then((r) => r.parsed as Record<string, unknown>);
      assert.deepEqual(await none("tera_tracker_list_comments", ["ASK-1"]), { ok: true, schema_version: 1, operation: "list_comments", issue_key: "ASK-1", comments: [] }, "no comments yet is an empty list");
      const asked = await none("tera_tracker_add_comment", ["ASK-1", "Needs an answer: x\n1. CSV?"]);
      assert.deepEqual([asked["comment_id"], asked["author"]], ["1", "terafactory"]);
      assert.match(String(asked["created_at"]), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      await none("tera_tracker_add_comment", ["ASK-1", 'A "CSV" download.', "sam"]);
      const listed = await none("tera_tracker_list_comments", ["ASK-1"]);
      valid(listed);
      assert.deepEqual((listed["comments"] as { id: string; author: string; body: string }[]).map((c) => [c.id, c.author, c.body]), [["1", "terafactory", "Needs an answer: x\n1. CSV?"], ["2", "sam", 'A "CSV" download.']]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tera_tracker_add_comment — the posted comment's id, time and author (KT-482)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-tracker-add-comment-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
    log = join(dir, "requests.log");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("jira", async () => {
    const { parsed } = await call("jira", "tera_tracker_add_comment", ["KT-12", "Needs an answer: x"], [{ match: "POST /issue/KT-12/comment", status: 201, body: { id: "100", created: "2026-10-12T10:00:00.000+0000", author: { accountId: "acc-bot" } } }], "FAKE_CURL_ROUTES");
    assert.deepEqual(parsed, { ok: true, operation: "add_comment", issue_key: "KT-12", comment_id: "100", created_at: "2026-10-12T10:00:00.000+0000", author: "acc-bot" });
  });

  it("github: posts through the REST API, whose answer carries them", async () => {
    const { parsed, requests } = await call("github", "tera_tracker_add_comment", ["42", "Needs an answer: x"], [{ match: "api -X POST repos/o/r/issues/42/comments", body: { id: 7, html_url: "https://github.com/o/r/issues/42#issuecomment-7", created_at: "2026-10-12T10:00:00Z", user: { login: "tera-bot" } } }], "FAKE_GH_ROUTES");
    assert.deepEqual(parsed, { ok: true, operation: "add_comment", issue_key: "42", comment_id: "7", url: "https://github.com/o/r/issues/42#issuecomment-7", created_at: "2026-10-12T10:00:00Z", author: "tera-bot" });
    assert.equal(requests[0], "api -X POST repos/o/r/issues/42/comments -f body=Needs an answer: x");
    const refused = await call("github", "tera_tracker_add_comment", ["42", "x"], [], "FAKE_GH_ROUTES", { FAKE_GH_FAIL: "1" });
    assert.equal(refused.parsed["reason"], "gh_comment_failed");
  });

  it("linear", async () => {
    const { parsed } = await call("linear", "tera_tracker_add_comment", ["ENG-7", "Needs an answer: x"], [
      { match: "POST api.linear.app", data: "issue(id:", body: { data: { issue: { id: "uuid-7" } } } },
      { match: "POST api.linear.app", data: "commentCreate", body: { data: { commentCreate: { success: true, comment: { id: "c-1", createdAt: "2026-10-12T10:00:00.000Z", user: { email: "bot@example.test" } } } } } },
    ], "FAKE_CURL_ROUTES");
    assert.deepEqual(parsed, { ok: true, operation: "add_comment", issue_key: "ENG-7", comment_id: "c-1", created_at: "2026-10-12T10:00:00.000Z", author: "bot@example.test" });
  });
});

describe("listComments — the loop's typed read (KT-482)", () => {
  let root: string;
  const custom = (body: string) => {
    mkdirSync(join(root, "adapters", "tracker"), { recursive: true });
    writeFileSync(join(root, "adapters", "tracker", "custom.sh"), `#!/usr/bin/env bash\nset -euo pipefail\ntera_tracker_list_comments() { printf '%s\\n' '${body}'; }\n"$@"\n`);
  };
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-list-comments-"));
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: custom\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("returns the validated comments", async () => {
    custom('{"ok":true,"schema_version":1,"operation":"list_comments","issue_key":"OPS-1","comments":[{"id":"1","author":"sam","created_at":"2026-10-12T10:00:00Z","body":"yes"}]}');
    const out = await listComments({ impl: "custom", issueKey: "OPS-1", repoRoot: root });
    assert.deepEqual(out.comments.map((c) => c.body), ["yes"]);
  });

  it("not configured: a tracker that cannot list comments is a TrackerReadError naming why", async () => {
    custom('{"ok":false,"reason":"not_configured","operation":"list_comments"}');
    await assert.rejects(listComments({ impl: "custom", issueKey: "OPS-1", repoRoot: root }), (e: unknown) => e instanceof TrackerReadError && /not_configured/.test(e.message));
  });

  it("an answer outside the contract is refused, never read", async () => {
    custom('{"ok":true,"schema_version":1,"operation":"list_comments","issue_key":"OPS-1","comments":[{"id":"1","body":"no author or time"}]}');
    await assert.rejects(listComments({ impl: "custom", issueKey: "OPS-1", repoRoot: root }), (e: unknown) => e instanceof TrackerReadError && /outside its contract/.test(e.message));
  });
});
