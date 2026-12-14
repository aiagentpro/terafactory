// what a ticket links is read through the git adapter: an
// Actions run's failed jobs, a pull request's words and failed checks, and an
// issue's words and last comments. The real adapter script runs; only gh is a
// fake on PATH, answering by argument.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "fake-bin");
let dir: string;

async function call(fn: string, args: string[], routes: unknown[]) {
  const table = join(dir, "routes.json");
  writeFileSync(table, JSON.stringify(routes));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_GH_ROUTES: table, FAKE_LOG: join(dir, "gh.log"), GH_TOKEN: "stub", GH_REPO: "acme/web", TERA_TRACE_ID: "00000000-0000-4000-8000-000000000454" };
  const r = await callAdapter({ category: "git", impl: "github", fn, args, repoRoot: dir, env });
  return r.parsed as Record<string, unknown>;
}

describe("the git adapter reads what a ticket links (KT-446, KT-455)", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "tera-gh-context-"));
    writeFileSync(join(dir, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n");
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it("a run's failed jobs, with the ids their logs are read by", async () => {
    const out = await call("tera_git_run_failed_jobs", ["37902630655"], [{ match: "actions/runs/37902630655/jobs", body: [{ id: 77, name: "E2E Full", conclusion: "failure", html_url: "https://x/77" }] }]);
    assert.deepEqual(out, { ok: true, operation: "run_failed_jobs", run_id: 37902630655, jobs: [{ id: 77, name: "E2E Full", conclusion: "failure", html_url: "https://x/77" }] });
  });

  it("a pull request's title, description and head, and the checks that failed on it", async () => {
    const out = await call("tera_git_pr_context", ["55"], [
      { match: "pulls/55", body: { number: 55, title: "Fix checkout", body: "Waits for the button.", state: "open", merged: false, head_sha: "abc123" } },
      { match: "commits/abc123/check-runs", body: [{ id: 77, name: "E2E Full", conclusion: "failure", html_url: "https://x/77" }] },
    ]);
    assert.equal(out["ok"], true);
    assert.deepEqual([out["number"], out["title"], out["state"], out["head_sha"]], [55, "Fix checkout", "open", "abc123"]);
    assert.deepEqual(out["failed_checks"], [{ id: 77, name: "E2E Full", conclusion: "failure", html_url: "https://x/77" }]);
  });

  it("an issue's title, labels and description, and its last comments", async () => {
    const out = await call("tera_git_issue_context", ["7"], [
      { match: "issues/7/comments", body: [{ author: "priya", body: "Seen on Safari." }] },
      { match: "issues/7", body: { number: 7, title: "Pay fails", body: "It times out.", state: "open", labels: ["bug"] } },
    ]);
    assert.equal(out["ok"], true);
    assert.deepEqual([out["title"], out["labels"], out["comments"]], ["Pay fails", ["bug"], [{ author: "priya", body: "Seen on Safari." }]]);
  });

  it("says why when the host refuses, and never throws", async () => {
    const out = await call("tera_git_pr_context", ["999"], []);
    assert.equal(out["ok"], false);
    assert.equal(out["reason"], "gh_pr_failed");
  });
});
