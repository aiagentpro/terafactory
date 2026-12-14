// sending a Jira ticket to the factory moved it straight to the
// active state, and failed when the board's workflow had no single transition
// from the ticket's status ("Backlog" → "Selected for Development" →
// "In Progress"). The adapter now walks up to three steps toward the status,
// never through a done one. The real adapter runs; only curl is a fake on PATH.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "fake-bin");

let dir: string;
let log: string;
let routes: string;

const status = (name: string, key: string) => ({ name, statusCategory: { key } });
const issue = (s: ReturnType<typeof status>) => ({ key: "PROJ-1", fields: { status: s, project: { key: "PROJ" } } });
const transitions = (...ts: [string, string, ReturnType<typeof status>][]) => ({ transitions: ts.map(([id, name, to]) => ({ id, name, to })) });
const statuses = [{ name: "Story", statuses: [status("Backlog", "new"), status("Selected for Development", "new"), status("In Progress", "indeterminate"), status("Done", "done")] }];

async function transition(table: unknown[], to = "In Progress") {
  writeFileSync(routes, JSON.stringify([{ match: "POST /issue/PROJ-1/transitions", status: 204, body: "" }, ...table]));
  writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_CURL_ROUTES: routes, JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "stub", TERA_TRACE_ID: "00000000-0000-4000-8000-000000000262" };
  const r = await callAdapter({ category: "tracker", impl: "jira", fn: "tera_tracker_transition", args: ["PROJ-1", to], repoRoot: dir, env }).catch((e: { parsed?: unknown }) => e);
  const posts = readFileSync(log, "utf8").trim().split("\n").filter((l) => l.endsWith("\tPOST")).map((l) => (JSON.parse(l.split("\t")[1]!) as { transition: { id: string } }).transition.id);
  return { parsed: (r as { parsed?: unknown }).parsed as { ok: boolean; hops?: number; already?: boolean; reason?: string }, posts };
}

describe("tera_tracker_transition walks the board's workflow to the status (KT-262)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-jira-transition-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
    log = join(dir, "requests.log");
    routes = join(dir, "routes.json");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("takes a transition that leads straight to the status in one step", async () => {
    const { parsed, posts } = await transition([
      { match: "GET /issue/PROJ-1/transitions", body: transitions(["21", "Start work", status("In Progress", "indeterminate")]) },
    ]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.hops, 1);
    assert.deepEqual(posts, ["21"]);
  });

  it("walks through an intermediate status when no single transition reaches it, never through Done", async () => {
    const { parsed, posts } = await transition([
      { match: "GET /issue/PROJ-1/transitions", seen: '"id":"11"', body: transitions(["21", "Start", status("In Progress", "indeterminate")]) },
      { match: "GET /issue/PROJ-1/transitions", body: transitions(["31", "Close", status("Done", "done")], ["11", "Select", status("Selected for Development", "new")]) },
      { match: "GET /issue/PROJ-1?fields", body: issue(status("Backlog", "new")) },
      { match: "GET /project/PROJ/statuses", body: statuses },
    ]);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.hops, 2);
    assert.deepEqual(posts, ["11", "21"], "selected first, then started; never closed");
  });

  it("refuses rather than pass through a done status, and moves nothing", async () => {
    const { parsed, posts } = await transition([
      { match: "GET /issue/PROJ-1/transitions", body: transitions(["31", "Close", status("Done", "done")]) },
      { match: "GET /issue/PROJ-1?fields", body: issue(status("Backlog", "new")) },
      { match: "GET /project/PROJ/statuses", body: statuses },
    ]);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "transition_not_found");
    assert.deepEqual(posts, []);
  });

  it("stops after three steps instead of walking in circles", async () => {
    const { parsed, posts } = await transition([
      { match: "GET /issue/PROJ-1/transitions", seen: '"id":"13"', body: transitions(["14", "Next", status("Waiting 4", "new")]) },
      { match: "GET /issue/PROJ-1/transitions", seen: '"id":"12"', body: transitions(["13", "Next", status("Waiting 3", "new")]) },
      { match: "GET /issue/PROJ-1/transitions", seen: '"id":"11"', body: transitions(["12", "Next", status("Waiting 2", "new")]) },
      { match: "GET /issue/PROJ-1/transitions", body: transitions(["11", "Next", status("Waiting 1", "new")]) },
      { match: "GET /issue/PROJ-1?fields", body: issue(status("Backlog", "new")) },
      { match: "GET /project/PROJ/statuses", body: statuses },
    ]);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.hops, 3);
    assert.deepEqual(posts, ["11", "12", "13"]);
  });

  it("is a no-op when the ticket is already in the status", async () => {
    const { parsed, posts } = await transition([
      { match: "GET /issue/PROJ-1/transitions", body: transitions(["31", "Close", status("Done", "done")]) },
      { match: "GET /issue/PROJ-1?fields", body: issue(status("In Progress", "indeterminate")) },
    ]);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.already, true);
    assert.deepEqual(posts, []);
  });
});
