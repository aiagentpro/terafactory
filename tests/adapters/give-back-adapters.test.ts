// — the adapter operations Give back uses: tera_tracker_unassign on
// Jira, Linear, GitHub and none, and tera_git_pr_close on GitHub and none;
// and 's tera_git_job_steps.
// The HTTP or CLI call each makes is captured; nothing reaches a real host.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

function run(script: string, fn: string, args: readonly string[], fake: string, env: NodeJS.ProcessEnv = {}): { out: Record<string, unknown>; status: number | null } {
  const r = spawnSync("bash", ["-c", `source "${join(ROOT, script)}" 2>/dev/null\n${fake}\n${fn} "$@"`, "--", ...args], { env: { ...process.env, ...env }, encoding: "utf8" });
  return { out: JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>, status: r.status };
}

/** A command named `name` on the PATH that logs its arguments and prints `stdout`. */
function fakeCli(name: string, stdout = ""): { dir: string; calls: () => string[][]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), `tera-fake-${name}-`));
  const log = join(dir, "calls.jsonl");
  writeFileSync(join(dir, name), `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.stdout.write(${JSON.stringify(stdout)});\n`);
  chmodSync(join(dir, name), 0o755);
  return { dir, calls: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("tera_tracker_unassign (KT-209)", () => {
  it("jira clears the assignee", () => {
    const body = join(tmpdir(), `tera-jira-unassign-${process.pid}.txt`);
    const { out } = run("factory/adapters/tracker/jira.sh", "tera_tracker_unassign", ["KT-9"], `_jira_curl() { printf '%s %s %s' "$1" "$2" "$3" > "${body}"; }`, { JIRA_BASE_URL: "https://fake.atlassian.net", JIRA_USER_EMAIL: "t@example.com", JIRA_API_TOKEN: "stub" });
    assert.deepEqual(out, { ok: true, operation: "unassign", issue_key: "KT-9" });
    assert.equal(readFileSync(body, "utf8"), 'PUT /issue/KT-9/assignee {"accountId":null}');
    rmSync(body, { force: true });
  });

  it("linear sets the assignee to null", () => {
    const body = join(tmpdir(), `tera-linear-unassign-${process.pid}.json`);
    const { out } = run("factory/adapters/tracker/linear.sh", "tera_tracker_unassign", ["ENG-7"], `_linear_gql() { printf '%s' "$1" > "${body}"; printf '{"data":{"issueUpdate":{"success":true}}}'; }`, { LINEAR_API_KEY: "stub" });
    assert.equal(out["ok"], true);
    const sent = JSON.parse(readFileSync(body, "utf8")) as { query: string; variables: { i: string } };
    assert.match(sent.query, /assigneeId: null/);
    assert.equal(sent.variables.i, "ENG-7");
    rmSync(body, { force: true });
  });

  it("linear assign builds its GraphQL payload on macOS's bash 3.2 too (it split nested quotes before)", () => {
    const body = join(tmpdir(), `tera-linear-assign-${process.pid}.jsonl`);
    const { out } = run("factory/adapters/tracker/linear.sh", "tera_tracker_assign", ["ENG-7", "bot"], `_linear_gql() { printf '%s\n' "$1" >> "${body}"; printf '{"data":{"users":{"nodes":[{"id":"u1"}]},"issueUpdate":{"success":true}}}'; }`, { LINEAR_API_KEY: "stub" });
    assert.equal(out["ok"], true);
    const sent = readFileSync(body, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { variables: Record<string, string> });
    assert.deepEqual(sent.map((q) => q.variables), [{ a: "bot" }, { i: "ENG-7", u: "u1" }]);
    rmSync(body, { force: true });
  });

  it("github removes the factory's label, whoever is assigned (ADR-100)", () => {
    const gh = fakeCli("gh");
    try {
      const { out } = run("factory/adapters/tracker/github.sh", "tera_tracker_unassign", ["42", ""], "", { PATH: `${gh.dir}:${process.env["PATH"]}`, GH_REPO: "acme/app" });
      assert.equal(out["ok"], true);
      assert.deepEqual(gh.calls(), [["issue", "edit", "42", "--repo", "acme/app", "--remove-label", "terafactory"]]);
    } finally {
      gh.cleanup();
    }
  });

  it("none is not configured", () => {
    assert.equal(run("factory/adapters/tracker/none.sh", "tera_tracker_unassign", ["X-1"], "").out["reason"], "not_configured");
  });
});

describe("tera_git_pr_close (KT-209)", () => {
  it("github closes the pull request with the comment", () => {
    const gh = fakeCli("gh");
    try {
      const { out } = run("factory/adapters/git/github.sh", "tera_git_pr_close", ["12", "Given back: not now"], "", { PATH: `${gh.dir}:${process.env["PATH"]}`, GH_REPO: "acme/app", GH_TOKEN: "stub" });
      assert.deepEqual(out, { ok: true, operation: "pr_close", pr: "12" });
      assert.deepEqual(gh.calls().at(-1), ["pr", "close", "12", "--repo", "acme/app", "--comment", "Given back: not now"]);
    } finally {
      gh.cleanup();
    }
  });

  it("none is not configured", () => {
    assert.equal(run("factory/adapters/git/none.sh", "tera_git_pr_close", ["12", "x"], "").out["reason"], "not_configured");
  });
});

describe("tera_git_job_steps (KT-208)", () => {
  it("github reads the job's steps and their conclusions", () => {
    const gh = fakeCli("gh", '[{"name":"Type check","conclusion":"failure"},{"name":"Tests","conclusion":"success"}]');
    try {
      const { out } = run("factory/adapters/git/github.sh", "tera_git_job_steps", ["109483064109"], "", { PATH: `${gh.dir}:${process.env["PATH"]}`, GH_REPO: "acme/app", GH_TOKEN: "stub" });
      assert.deepEqual(out, { ok: true, operation: "job_steps", job_id: 109483064109, steps: [{ name: "Type check", conclusion: "failure" }, { name: "Tests", conclusion: "success" }] });
      assert.deepEqual(gh.calls().at(-1), ["api", "repos/acme/app/actions/jobs/109483064109", "--jq", "[.steps[] | {name, conclusion}]"]);
    } finally {
      gh.cleanup();
    }
  });

  it("none is not configured", () => {
    assert.equal(run("factory/adapters/git/none.sh", "tera_git_job_steps", ["1"], "").out["reason"], "not_configured");
  });
});
