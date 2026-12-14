// tera_tracker_discover looks up what Jira credentials can see —
// the token's own account, its projects, a project's statuses by category —
// so connecting Jira needs only the site, email and token. The real adapter
// runs; only curl is a fake on PATH. Other trackers are not_configured.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const validate = compileContract(buildAjv(), "tracker-discover.schema.yaml");
const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "fake-bin");
const ME = { accountId: "acc-42", displayName: "Terafactory Bot" };
const STATUSES = [
  { name: "Story", statuses: [{ name: "Backlog", statusCategory: { key: "new" } }, { name: "In Progress", statusCategory: { key: "indeterminate" } }, { name: "Done", statusCategory: { key: "done" } }] },
  { name: "Bug", statuses: [{ name: "Backlog", statusCategory: { key: "new" } }, { name: "In Review", statusCategory: { key: "indeterminate" } }] },
];

let dir: string;
let log: string;
let routes: string;

async function discover(impl: string, args: string[], table: unknown[]) {
  writeFileSync(routes, JSON.stringify(table));
  writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_CURL_ROUTES: routes, JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "stub", LINEAR_API_KEY: "stub", TERA_TRACE_ID: "00000000-0000-4000-8000-000000000189" };
  const r = await callAdapter({ category: "tracker", impl, fn: "tera_tracker_discover", args, repoRoot: dir, env });
  return { parsed: r.parsed as Record<string, unknown>, requests: readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("\t")[0]) };
}

describe("tera_tracker_discover — contract suite (KT-189)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-discover-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    routes = join(dir, "routes.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("jira: the token's account, its one project, and that project's statuses once each with their category", async () => {
    const { parsed, requests } = await discover("jira", [], [
      { match: "GET /myself", body: ME },
      { match: "GET /project/search", body: { values: [{ key: "SHOP", name: "Shop Front" }] } },
      { match: "GET /project/SHOP/statuses", body: STATUSES },
    ]);
    assert.ok(validate(parsed), JSON.stringify(validate.errors));
    assert.deepEqual(parsed, {
      ok: true, operation: "discover", account: { id: "acc-42", name: "Terafactory Bot" }, projects: [{ key: "SHOP", name: "Shop Front" }], project: "SHOP",
      statuses: [{ name: "Backlog", category: "new" }, { name: "In Progress", category: "indeterminate" }, { name: "Done", category: "done" }, { name: "In Review", category: "indeterminate" }],
    });
    assert.deepEqual(requests, ["https://jira.example.test/rest/api/3/myself", "https://jira.example.test/rest/api/3/project/search?maxResults=100&orderBy=name", "https://jira.example.test/rest/api/3/project/SHOP/statuses"]);
  });

  it("jira: with several projects and none asked for, lists them and reads no statuses; with one asked for, reads its statuses", async () => {
    const table = [{ match: "GET /myself", body: ME }, { match: "GET /project/search", body: { values: [{ key: "KAN", name: "Kanban" }, { key: "SHOP", name: "Shop Front" }] } }, { match: "GET /project/KAN/statuses", body: STATUSES }];
    const several = await discover("jira", [], table);
    assert.ok(validate(several.parsed), JSON.stringify(validate.errors));
    assert.deepEqual([several.parsed["project"], several.parsed["statuses"], several.requests.length], [null, [], 2]);
    const one = await discover("jira", ["KAN"], table);
    assert.equal(one.parsed["project"], "KAN");
    assert.equal((one.parsed["statuses"] as unknown[]).length, 4);
  });

  it("jira: a refused login says so and nothing else is asked", async () => {
    const { parsed, requests } = await discover("jira", [], [{ match: "GET /myself", status: 401, body: { errorMessages: ["Client must be authenticated"] } }]);
    assert.equal(parsed["ok"], false);
    assert.equal(parsed["reason"], "login_refused");
    assert.equal(requests.length, 1);
  });

  it("other trackers are not configured for it", async () => {
    for (const impl of ["none", "linear", "github"]) assert.deepEqual((await discover(impl, [], [])).parsed, { ok: false, reason: "not_configured", operation: "discover" }, impl);
  });
});
