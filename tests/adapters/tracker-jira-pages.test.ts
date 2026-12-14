// the floor's backlog read only the first hundred of the tickets
// waiting in Jira, oldest first, so a ticket created after a hundred others
// was never offered. The adapter now reads page after page up to a bound, and
// says when the tracker held more than it read. The real adapter runs; only
// curl is a fake on PATH, answering by page token.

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
let routes: string;

const issue = (n: number) => ({ key: `PROJ-${n}`, fields: { summary: `Ticket ${n}`, description: null, status: { name: "To Do" }, labels: [], priority: { id: "3" }, updated: null, issuelinks: [] } });
const page = (from: number, to: number, next?: string) => ({ issues: Array.from({ length: to - from + 1 }, (_, i) => issue(from + i)), ...(next ? { nextPageToken: next, isLast: false } : { isLast: true }) });

async function available(table: unknown[]) {
  writeFileSync(routes, JSON.stringify(table));
  writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_CURL_ROUTES: routes, JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "stub", TERA_TRACE_ID: "00000000-0000-4000-8000-000000000444" };
  const r = await callAdapter({ category: "tracker", impl: "jira", fn: "tera_tracker_list_available", args: ["PROJ", "To Do", "acc-bot"], repoRoot: dir, env });
  return { parsed: r.parsed as { issues: { key: string }[]; truncated?: boolean }, requests: readFileSync(log, "utf8").trim().split("\n").filter((l) => l.includes("/search/jql")) };
}

describe("tera_tracker_list_available reads every page of the backlog (KT-444)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-jira-pages-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    routes = join(dir, "routes.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("follows the page token until the last page, so the newest ticket is offered", async () => {
    // Routes are matched first to last: the later pages name their token, the first page matches any search.
    const { parsed, requests } = await available([
      { match: "POST /search/jql", data: '"nextPageToken": "T3"', body: page(201, 237) },
      { match: "POST /search/jql", data: '"nextPageToken": "T2"', body: page(101, 200, "T3") },
      { match: "POST /search/jql", body: page(1, 100, "T2") },
    ]);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    assert.equal(parsed.issues.length, 237);
    assert.equal(parsed.issues.at(-1)!.key, "PROJ-237", "the newest is there");
    assert.equal(parsed.truncated, undefined, "nothing was left unread");
    assert.equal(requests.length, 3);
  });

  it("says when the tracker held more than the bound it reads", async () => {
    // Every page says there is another: the adapter stops at ten pages and tells that it did.
    const table = [{ match: "POST /search/jql", body: page(1, 100, "ALWAYS") }];
    const { parsed, requests } = await available(table);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    assert.equal(requests.length, 10);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.issues.length, 1000);
  });

  it("is one request for a backlog that fits a page, as before", async () => {
    const { parsed, requests } = await available([{ match: "POST /search/jql", body: page(1, 5) }]);
    assert.equal(parsed.issues.length, 5);
    assert.equal(requests.length, 1);
    assert.equal(parsed.truncated, undefined);
  });
});

describe("tera_tracker_list_available carries each ticket's type, epic and sprint (KT-496)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-jira-kinds-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    routes = join(dir, "routes.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const epic = { key: "PROJ-1", fields: { summary: "Search", issuetype: { name: "Epic", hierarchyLevel: 1 } } };
  const ticket = (key: string, fields: Record<string, unknown>) => ({ key, fields: { summary: key, description: null, status: { name: "To Do" }, labels: [], priority: { id: "3" }, updated: null, issuelinks: [], ...fields } });

  it("asks for the sprint field the site names, and reads kind, epic and the current sprint", async () => {
    const { parsed, requests } = await available([
      { match: "GET /rest/api/3/field", body: [{ id: "summary", schema: { type: "string" } }, { id: "customfield_10777", schema: { type: "array", custom: "com.pyxis.greenhopper.jira:gh-sprint" } }] },
      { match: "POST /search/jql", body: { isLast: true, issues: [
        ticket("PROJ-2", { issuetype: { name: "Story", hierarchyLevel: 0 }, parent: epic, customfield_10777: [{ id: 7, name: "Sprint 7", state: "closed" }, { id: 8, name: "Sprint 8", state: "active" }] }),
        ticket("PROJ-3", { issuetype: { name: "Bug", hierarchyLevel: 0 }, customfield_10777: [{ id: 9, name: "Sprint 9", state: "future", startDate: "2026-11-01" }] }),
        ticket("PROJ-4", { issuetype: { name: "Sub-task", subtask: true, hierarchyLevel: -1 }, parent: { key: "PROJ-2", fields: { summary: "PROJ-2", issuetype: { name: "Story", hierarchyLevel: 0 } } } }),
        ticket("PROJ-5", { issuetype: { name: "Chore" } }),
      ] } },
    ]);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    const fields = JSON.parse(requests[0]!.split("\t")[1]!).fields as string[];
    assert.ok(["issuetype", "parent", "customfield_10777"].every((f) => fields.includes(f)), "the sprint field is the site's own");
    const byKey = Object.fromEntries((parsed.issues as unknown as { key: string; type?: unknown; epic?: unknown; sprint?: unknown }[]).map((i) => [i.key, i]));
    assert.deepEqual(byKey["PROJ-2"]!.type, { kind: "story", name: "Story" });
    assert.deepEqual(byKey["PROJ-2"]!.epic, { key: "PROJ-1", title: "Search", url: "https://jira.example.test/browse/PROJ-1" });
    assert.deepEqual(byKey["PROJ-2"]!.sprint, { id: "8", name: "Sprint 8", state: "active" }, "the active sprint, not the one it was carried from");
    assert.deepEqual([byKey["PROJ-3"]!.type, byKey["PROJ-3"]!.sprint], [{ kind: "bug", name: "Bug" }, { id: "9", name: "Sprint 9", state: "future" }]);
    assert.deepEqual([byKey["PROJ-4"]!.type, byKey["PROJ-4"]!.epic], [{ kind: "subtask", name: "Sub-task" }, undefined], "a sub-task's parent is its story, not an epic");
    assert.deepEqual([byKey["PROJ-5"]!.type, byKey["PROJ-5"]!.sprint], [{ kind: "task", name: "Chore" }, undefined]);
  });

  it("lists the backlog without sprints when the site has no sprint field or the lookup fails", async () => {
    const { parsed, requests } = await available([
      { match: "GET /rest/api/3/field", status: 500, body: "boom" },
      { match: "POST /search/jql", body: { isLast: true, issues: [ticket("PROJ-6", { issuetype: { name: "Story" } })] } },
    ]);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    assert.equal((JSON.parse(requests[0]!.split("\t")[1]!).fields as string[]).some((f) => f.startsWith("customfield")), false);
    assert.equal((parsed.issues[0] as { sprint?: unknown }).sprint, undefined);
  });
});

