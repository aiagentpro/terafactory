// Golden tests for tracker=none impl. Real adapter impls (jira, linear,
// github-issues) must pass the same set of golden assertions modulo
// "not_configured" responses for read operations.
//
// phase 3 of the archived docs/archive/build-plan.md.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

interface AdapterJsonOk {
  readonly ok: true;
  readonly operation: string;
  readonly issue_key?: string;
  readonly artifact?: string;
}
describe("tracker=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-tracker-none-"));
    // A consumer project must have agentic.config.yaml for tera_root() to resolve.
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n",
    );
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("list_sprints returns ok with empty list when no sprint files exist", async () => {
    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_list_sprints",
      args: ["TEST", "active"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: boolean; operation: string; project: string; sprints: unknown[] };
    assert.equal(json.ok, true);
    assert.equal(json.operation, "list_sprints");
    assert.equal(json.project, "TEST");
    assert.ok(Array.isArray(json.sprints), "sprints must be an array");
    assert.equal(json.sprints.length, 0, "no sprint files → empty list");
  });

  it("get_sprint_issues returns empty list when no issues have matching sprint field", async () => {
    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_get_sprint_issues",
      args: ["sprint-99"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001b" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: boolean; sprint_id: string; issues: unknown[] };
    assert.equal(json.ok, true);
    assert.equal(json.sprint_id, "sprint-99");
    assert.ok(Array.isArray(json.issues));
    assert.equal(json.issues.length, 0);
  });

  it("get_sprint_issues returns issues whose sprint field matches", async () => {
    // First create an issue and assign it to a sprint via update_issue.
    await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_update_issue",
      args: ["DEMO-1", "sprint", "sprint-42"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001c" },
    });

    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_get_sprint_issues",
      args: ["sprint-42"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001d" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: boolean; sprint_id: string; issues: Array<Record<string, string>> };
    assert.equal(json.ok, true);
    assert.equal(json.issues.length, 1);
    assert.equal(json.issues[0]!["sprint"], "sprint-42");
  });

  it("close_sprint creates a sprint file with state=closed", async () => {
    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_close_sprint",
      args: ["sprint-closed-1"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001e" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: boolean; sprint_id: string };
    assert.equal(json.ok, true);
    assert.equal(json.sprint_id, "sprint-closed-1");

    // Verify the sprint now appears in list_sprints with state=closed.
    const listResult = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_list_sprints",
      args: ["DEMO", "closed"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001f" },
    });
    const listJson = listResult.parsed as { sprints: Array<{ state: string }> };
    assert.ok(listJson.sprints.some((s) => s.state === "closed"), "closed sprint appears in list");
  });

  it("get_issue returns not_found when issue file is absent", async () => {
    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_get_issue",
      args: ["DOES-NOT-EXIST"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000001g" },
    });
    assert.equal(result.ok, false); // adapter exits 1 on not_found
    const json = result.parsed as { ok: boolean; reason: string };
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_found");
  });

  it("add_comment writes a markdown file under .terafactory/artifacts/tracker/comments/", async () => {
    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_add_comment",
      args: ["ABC-1", "BMAD-KICKOFF v1\nSomething useful."],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000002" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonOk;
    assert.equal(json.ok, true);
    assert.equal(json.operation, "add_comment");
    assert.equal(json.issue_key, "ABC-1");
    assert.ok(json.artifact);
    assert.ok(existsSync(json.artifact!));

    const commentsDir = join(consumerRoot, ".terafactory/artifacts/tracker/comments/ABC-1");
    const entries = readdirSync(commentsDir);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!, /\.md$/);
  });

  it("create_companion_test creates a linked test issue", async () => {
    const result = await callAdapter({
      category: "tracker",
      impl: "none",
      fn: "tera_tracker_create_companion_test",
      args: ["ABC-7"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000003" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: true; operation: string; story: string; test: string };
    assert.equal(json.ok, true);
    assert.equal(json.operation, "create_companion_test");
    assert.equal(json.story, "ABC-7");
    assert.match(json.test, /^ABC-LOCAL-/);
  });
});
