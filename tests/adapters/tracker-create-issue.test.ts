// R4 — tera_tracker_create_issue on GitHub and Linear, as Add work and
// File a fix use it. GitHub: `gh issue create` prints the new issue's URL
// (it has no --json), so the number is read from it, and a label the
// repository lacks is retried without it. Linear: a GraphQL error answers
// 200 with no issue, which is a failed create, never ok with no key. Jira
// (AW-13): a story cannot hold stories, so a child of a story is made under
// the story's own epic and linked back to it; a failure is reported as
// JSON however many lines Jira's error has.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

/** Runs one adapter function with `fake` defined after sourcing it; returns its last JSON line and exit status. */
function call(adapter: "github" | "linear" | "jira", fn: string, args: readonly string[], fake: string, env: NodeJS.ProcessEnv): { out: Record<string, unknown>; status: number | null } {
  const r = spawnSync("bash", ["-c", `source "${join(ROOT, `factory/adapters/tracker/${adapter}.sh`)}" 2>/dev/null\n${fake}\n${fn} "$@"`, "--", ...args], { env: { ...process.env, ...env }, encoding: "utf8" });
  return { out: JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>, status: r.status };
}

/** A `gh` that logs its arguments and prints an issue URL, refusing a --label when REFUSE_LABEL is set. */
function fakeGh(): { dir: string; calls: () => string[][]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tera-fake-gh-"));
  const log = join(dir, "calls.jsonl");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.includes("--json")) { process.stderr.write("unknown flag: --json\\n"); process.exit(1); }
if (process.env.REFUSE_LABEL && args.includes("--label")) { process.stderr.write("could not add label: 'bug' not found\\n"); process.exit(1); }
process.stdout.write("Creating issue in acme/app\\n\\nhttps://github.com/acme/app/issues/42\\n");
`);
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, calls: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("github tera_tracker_create_issue (KT-201 R4)", () => {
  it("creates the issue with its label and reads the number from the URL gh prints", () => {
    const gh = fakeGh();
    try {
      const { out, status } = call("github", "tera_tracker_create_issue", ["acme/app", "bug", "Fix python-checks on dev", "21 errors."], "", { PATH: `${gh.dir}:${process.env["PATH"]}` });
      assert.deepEqual([status, out], [0, { ok: true, operation: "create_issue", issue_key: "42" }]);
      assert.deepEqual(gh.calls(), [["issue", "create", "--repo", "acme/app", "--title", "Fix python-checks on dev", "--body", "21 errors.", "--label", "bug"]]);
    } finally {
      gh.cleanup();
    }
  });

  it("names no repository for a hosted project's bare name, so gh reads the clone's own remote, as listing does (KT-751)", () => {
    const gh = fakeGh();
    try {
      const { out, status } = call("github", "tera_tracker_create_issue", ["tera-demo-boutique", "Story", "t", "d"], "", { PATH: `${gh.dir}:${process.env["PATH"]}` });
      assert.equal(status, 0);
      assert.deepEqual(out, { ok: true, operation: "create_issue", issue_key: "42" });
      assert.deepEqual(gh.calls(), [["issue", "create", "--title", "t", "--body", "d", "--label", "Story"]]);
      call("github", "tera_tracker_create_issue", ["tera-demo-boutique", "Story", "t", "d"], "", { PATH: `${gh.dir}:${process.env["PATH"]}`, GH_REPO: "acme/app" });
      assert.deepEqual(gh.calls().at(-1)!.slice(0, 4), ["issue", "create", "--repo", "acme/app"], "GH_REPO still wins");
    } finally {
      gh.cleanup();
    }
  });

  it("retries without the label when the repository lacks it", () => {
    const gh = fakeGh();
    try {
      const { out } = call("github", "tera_tracker_create_issue", ["acme/app", "bug", "t", "d"], "", { PATH: `${gh.dir}:${process.env["PATH"]}`, REFUSE_LABEL: "1" });
      assert.equal(out["issue_key"], "42");
      assert.equal(gh.calls().length, 2);
      assert.equal(gh.calls()[1]!.includes("--label"), false);
    } finally {
      gh.cleanup();
    }
  });
});

describe("linear tera_tracker_create_issue (KT-201 R4)", () => {
  const env = { LINEAR_API_KEY: "stub", LINEAR_TEAM_ID: "team-1" };

  it("creates the issue in the team and answers its identifier", () => {
    const { out, status } = call("linear", "tera_tracker_create_issue", ["ENG", "bug", "Fix it", "d"], `_linear_gql() { printf '%s' "$1" > "$BODY_FILE"; printf '{"data":{"issueCreate":{"success":true,"issue":{"id":"i-1","identifier":"ENG-7"}}}}'; }`, { ...env, BODY_FILE: join(tmpdir(), `tera-linear-${process.pid}.json`) });
    assert.deepEqual([status, out], [0, { ok: true, operation: "create_issue", issue_key: "ENG-7" }]);
    const sent = String((JSON.parse(readFileSync(join(tmpdir(), `tera-linear-${process.pid}.json`), "utf8")) as { query: string }).query);
    assert.match(sent, /teamId: "team-1"/);
    assert.match(sent, /title: "Fix it"/);
    rmSync(join(tmpdir(), `tera-linear-${process.pid}.json`), { force: true });
  });

  it("is a typed failure, never ok with no key, when Linear answers an error", () => {
    const { out, status } = call("linear", "tera_tracker_create_issue", ["ENG", "bug", "Fix it", "d"], `_linear_gql() { printf '{"data":null,"errors":[{"message":"Argument Validation Error"}]}'; }`, env);
    assert.equal(status, 1);
    assert.equal(out["reason"], "linear_create_failed");
  });
});

/** A _jira_curl that logs each call and answers AW-13 as a story under epic AW-8, AW-8 as an epic, and a create as AW-200 (or fails with a two-line error). */
function fakeJira(log: string, failCreate = false): string {
  return `_jira_curl() {
  printf '%s %s %s\\n' "$1" "$2" "\${3:-}" >> "${log}"
  case "$1 $2" in
    "GET /issue/AW-13"*) printf '{"fields":{"issuetype":{"name":"Story","hierarchyLevel":0},"parent":{"key":"AW-8"}}}' ;;
    "GET /issue/AW-8"*) printf '{"fields":{"issuetype":{"name":"Epic","hierarchyLevel":1}}}' ;;
    "POST /issue") ${failCreate ? `printf '{"errorMessages":[],"errors":{"summary":"You must specify a summary"}}\\ncurl: (22) The requested URL returned error: 400'; return 22` : `printf '{"id":"1","key":"AW-200"}'`} ;;
    *) printf '{}' ;;
  esac
}`;
}

const JIRA_ENV = { JIRA_BASE_URL: "https://tracker.example.test", JIRA_USER_EMAIL: "t@example.test", JIRA_API_TOKEN: "stub" };

describe("jira tera_tracker_create_issue (AW-13)", () => {
  it("makes a child of a story under the story's epic, and links it back to the story", () => {
    const log = join(mkdtempSync(join(tmpdir(), "tera-jira-")), "calls.log");
    const { out } = call("jira", "tera_tracker_create_issue", ["AW", "story", "Remove the reports routes", "Split from AW-13.", "AW-13"], fakeJira(log), JIRA_ENV);
    assert.deepEqual(out, { ok: true, operation: "create_issue", issue_key: "AW-200" });
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /POST \/issue \{.*"parent": \{"key": "AW-8"\}/, "under the epic, not the story");
    assert.match(calls, /POST \/issueLink .*"Relates".*AW-200.*AW-13|POST \/issueLink .*AW-13.*AW-200/, "linked back to the story it was split from");
  });

  it("keeps an epic as the parent and links nothing", () => {
    const log = join(mkdtempSync(join(tmpdir(), "tera-jira-")), "calls.log");
    const { out } = call("jira", "tera_tracker_create_issue", ["AW", "story", "A story", "d", "AW-8"], fakeJira(log), JIRA_ENV);
    assert.equal(out["issue_key"], "AW-200");
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /"parent": \{"key": "AW-8"\}/);
    assert.doesNotMatch(calls, /issueLink/);
  });

  it("reports a failed create as JSON naming Jira's reason, even when the error spans lines", () => {
    const log = join(mkdtempSync(join(tmpdir(), "tera-jira-")), "calls.log");
    const { out, status } = call("jira", "tera_tracker_create_issue", ["AW", "story", "t", "d", "AW-8"], fakeJira(log, true), JIRA_ENV);
    assert.equal(status, 1);
    assert.equal(out["ok"], false);
    assert.match(String(out["detail"]), /You must specify a summary[\s\S]*returned error: 400/);
  });
});
