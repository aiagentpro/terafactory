// Golden tests for git=none adapter.
// Real impls (github, gitlab) must return not_configured for host-API
// operations and valid JSON for git-local operations (branch_push, branch_exists).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

interface AdapterJsonNotConfigured {
  readonly ok: false;
  readonly reason: "not_configured";
  readonly operation: string;
}

describe("git=none adapter (golden)", () => {
  let consumerRoot: string;

  before(() => {
    consumerRoot = mkdtempSync(join(tmpdir(), "tera-git-none-"));
    writeFileSync(
      join(consumerRoot, "agentic.config.yaml"),
      "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n",
    );
    // Init a git repo so tera_root() and git commands resolve without error.
    spawnSync("git", ["init"], { cwd: consumerRoot });
    spawnSync("git", ["config", "user.email", "ci@test"], { cwd: consumerRoot });
    spawnSync("git", ["config", "user.name", "CI"], { cwd: consumerRoot });
  });

  after(() => {
    rmSync(consumerRoot, { recursive: true, force: true });
  });

  it("pr_update_body returns not_configured (KT-180)", async () => {
    const result = await callAdapter({ category: "git", impl: "none", fn: "tera_git_pr_update_body", args: ["1", "body"], repoRoot: consumerRoot, env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000031" } });
    assert.deepEqual(result.parsed, { ok: false, reason: "not_configured", operation: "pr_update_body" });
  });

  it("pr_create returns not_configured", async () => {
    const result = await callAdapter({
      category: "git",
      impl: "none",
      fn: "tera_git_pr_create",
      args: ["main", "feat/TEST-1", "My PR", "body"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000030" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as AdapterJsonNotConfigured;
    assert.equal(json.ok, false);
    assert.equal(json.reason, "not_configured");
  });

  it("branch_exists returns ok=true exists=false for a branch that does not exist on origin", async () => {
    const result = await callAdapter({
      category: "git",
      impl: "none",
      fn: "tera_git_branch_exists",
      args: ["feat/nonexistent-branch"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000031" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: boolean; operation: string; branch: string; exists: boolean };
    assert.equal(json.ok, true);
    assert.equal(json.operation, "branch_exists");
    assert.equal(json.branch, "feat/nonexistent-branch");
    assert.equal(json.exists, false, "No origin remote → branch cannot exist");
  });

  it("branch_push returns ok=true noop for none adapter", async () => {
    const result = await callAdapter({
      category: "git",
      impl: "none",
      fn: "tera_git_branch_push",
      args: ["feat/TEST-1"],
      repoRoot: consumerRoot,
      env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000032" },
    });
    assert.equal(result.ok, true);
    const json = result.parsed as { ok: boolean; operation: string; reason: string };
    assert.equal(json.ok, true);
    assert.equal(json.reason, "noop");
  });

  it("rebase performs a real local rebase so the account-free merge queue certifies an honest subject", async () => {
    const repo = mkdtempSync(join(tmpdir(), "tera-git-none-rebase-"));
    try {
      const g = (...a: string[]) => {
        const r = spawnSync("git", a, { cwd: repo, encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim();
      };
      g("init", "-q", "-b", "main");
      g("config", "user.email", "ci@test");
      g("config", "user.name", "CI");
      writeFileSync(join(repo, "a.txt"), "a\n");
      g("add", ".");
      g("commit", "-q", "-m", "c0");
      g("checkout", "-q", "-b", "unit");
      writeFileSync(join(repo, "u.txt"), "u\n");
      g("add", ".");
      g("commit", "-q", "-m", "u1");
      g("checkout", "-q", "main");
      writeFileSync(join(repo, "m.txt"), "m\n");
      g("add", ".");
      g("commit", "-q", "-m", "c1");
      const base = g("rev-parse", "HEAD");
      g("checkout", "-q", "unit");

      const result = await callAdapter({ category: "git", impl: "none", fn: "tera_git_rebase", args: ["--onto", base], repoRoot: repo, env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000033" } });

      assert.deepEqual(result.parsed, { ok: true, operation: "rebase", base });
      assert.equal(g("merge-base", "HEAD", "main"), base);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("rebase without --onto is a usage_error, not not_configured", async () => {
    const result = await callAdapter({ category: "git", impl: "none", fn: "tera_git_rebase", args: ["main"], repoRoot: consumerRoot, env: { ...process.env, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000034" } });
    const json = result.parsed as { ok: boolean; reason: string };
    assert.equal(json.ok, false);
    assert.equal(json.reason, "usage_error");
  });
});
