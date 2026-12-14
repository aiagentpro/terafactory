// Golden tests for the git=github adapter's merge-queue operations
// (W3-RUNNER-009, FR-EXEC-05, CONTRACT.md "Merge-queue options"): a stub
// `gh` on PATH records its argv (no network, no credentials), and
// branch_push runs real `git push` against a bare origin the test owns.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

const MERGE_COMMIT = "4".repeat(40);

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

describe("git=github adapter — merge-queue options (golden)", () => {
  let root: string;
  let repo: string;
  let origin: string;
  let binDir: string;
  let argvLog: string;
  let env: NodeJS.ProcessEnv;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-git-github-"));
    repo = join(root, "repo");
    origin = join(root, "origin.git");
    binDir = join(root, "bin");
    argvLog = join(root, "gh-argv.log");
    spawnSync("mkdir", ["-p", repo, binDir]);
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "ci@test");
    git(repo, "config", "user.name", "CI");
    git(repo, "remote", "add", "origin", origin);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "c0");
    git(repo, "push", "-q", "origin", "main");

    // Stub gh: log argv; `pr view --json mergeCommit` answers the merge sha.
    writeFileSync(
      join(binDir, "gh"),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${argvLog}"\nif [ "$1 $2" = "pr view" ]; then printf '%s\\n' "${MERGE_COMMIT}"; fi\nif [ "$1" = "api" ]; then printf '%s\\n' "\${FAKE_ALLOWED:-}"; fi\nexit 0\n`,
    );
    chmodSync(join(binDir, "gh"), 0o755);
    env = { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}`, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000040" };
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function lastArgv(): string {
    return readFileSync(argvLog, "utf8").trim().split("\n").filter((l) => l.startsWith("pr merge")).pop() ?? "";
  }

  it("pr_merge passes --match-head-commit through and reports the merge commit", async () => {
    const sha = "1".repeat(40);
    const result = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_merge", args: ["12", "squash", "--match-head-commit", sha], repoRoot: repo, env });
    assert.deepEqual(result.parsed, { ok: true, operation: "pr_merge", pr_number: 12, strategy: "squash", merge_commit: MERGE_COMMIT });
    assert.equal(lastArgv(), `pr merge 12 --squash --match-head-commit ${sha}`);
  });

  it("pr_merge --auto enqueues into the host merge queue and reports enqueued", async () => {
    const sha = "2".repeat(40);
    const result = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_merge", args: ["13", "rebase", "--auto", "--match-head-commit", sha], repoRoot: repo, env });
    assert.deepEqual(result.parsed, { ok: true, operation: "pr_merge", pr_number: 13, strategy: "rebase", enqueued: true });
    assert.equal(lastArgv(), `pr merge 13 --rebase --auto --match-head-commit ${sha}`);
  });

  it("pr_merge uses the first merge method the repository allows when the asked-for one is not (KT-473)", async () => {
    const mergeOnly = { ...env, FAKE_ALLOWED: "merge" };
    const result = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_merge", args: ["16", "squash"], repoRoot: repo, env: mergeOnly });
    assert.equal((result.parsed as { strategy: string }).strategy, "merge");
    assert.equal(lastArgv(), "pr merge 16 --merge");
    const both = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_merge", args: ["17", "rebase"], repoRoot: repo, env: { ...env, FAKE_ALLOWED: "squash merge rebase" } });
    assert.equal((both.parsed as { strategy: string }).strategy, "rebase", "an allowed method is kept");
    assert.equal(lastArgv(), "pr merge 17 --rebase");
  });

  it("pr_merge never passes --json (gh pr merge has no such flag)", async () => {
    await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_merge", args: ["14", "merge"], repoRoot: repo, env });
    assert.equal(lastArgv(), "pr merge 14 --merge");
  });

  it("pr_merge rejects an unknown option and a --match-head-commit without a sha", async () => {
    for (const args of [["15", "squash", "--admin"], ["15", "squash", "--match-head-commit"]]) {
      const result = await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_merge", args, repoRoot: repo, env });
      assert.equal((result.parsed as { reason: string }).reason, "usage_error");
    }
  });

  it("branch_push --force-with-lease overwrites the remote only while it still points at the leased sha", async () => {
    git(repo, "checkout", "-q", "-b", "unit");
    writeFileSync(join(repo, "u.txt"), "u1\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "u1");
    git(repo, "push", "-q", "origin", "unit");
    const published = git(repo, "rev-parse", "HEAD");
    git(repo, "commit", "-q", "--amend", "-m", "u1 rebased");
    const rewritten = git(repo, "rev-parse", "HEAD");

    const stale = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_push", args: ["unit", `--force-with-lease=${"0".repeat(40)}`], repoRoot: repo, env });
    assert.equal((stale.parsed as { reason: string }).reason, "git_push_failed", "a lease on the wrong sha is refused");
    assert.equal(git(origin, "rev-parse", "refs/heads/unit"), published);

    const ok = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_push", args: ["unit", `--force-with-lease=${published}`], repoRoot: repo, env });
    assert.deepEqual(ok.parsed, { ok: true, operation: "branch_push", branch: "unit" });
    assert.equal(git(origin, "rev-parse", "refs/heads/unit"), rewritten);
  });

  it("branch_push rejects a second argument that is not a lease", async () => {
    const result = await callAdapter({ category: "git", impl: "github", fn: "tera_git_branch_push", args: ["unit", "--force"], repoRoot: repo, env });
    assert.equal((result.parsed as { reason: string }).reason, "usage_error");
  });
});

describe("git=github adapter — pr_checks (golden, KT-135)", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-git-github-checks-"));
    const bin = join(root, "bin");
    spawnSync("mkdir", ["-p", bin]);
    // Stub gh: prints GH_STUB_OUT and exits GH_STUB_RC, as `gh pr checks` does while checks fail (1) or are pending (8).
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${join(root, "argv.log")}"\nprintf '%s' "$GH_STUB_OUT"\nexit "\${GH_STUB_RC:-0}"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    env = { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000041" };
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  const checks = async (out: string, rc: number) =>
    (await callAdapter({ category: "git", impl: "github", fn: "tera_git_pr_checks", args: ["7"], repoRoot: root, env: { ...env, GH_STUB_OUT: out, GH_STUB_RC: String(rc) } })).parsed as { ok: boolean; reason?: string; checks?: unknown[] };

  it("reports gh's normalised bucket as the check state", async () => {
    await checks("[]", 0);
    assert.match(readFileSync(join(root, "argv.log"), "utf8"), /--json name,bucket,link/);
  });

  it("still reports the checks when gh exits non-zero because one is pending or failing", async () => {
    const pending = '[{"name":"ci","state":"pending","link":"https://x"}]';
    assert.deepEqual(await checks(pending, 8), { ok: true, operation: "pr_checks", pr_number: 7, checks: [{ name: "ci", state: "pending", link: "https://x" }] });
    assert.equal((await checks('[{"name":"ci","state":"fail","link":""}]', 1)).checks?.length, 1);
  });

  it("reports no checks, not a failure, for a PR whose checks have not registered yet", async () => {
    assert.deepEqual((await checks("no checks reported on the 'tera/X-1' branch", 1)).checks, []);
  });

  it("is a typed failure when gh fails for any other reason", async () => {
    const r = await checks("HTTP 401: Bad credentials", 1);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "gh_pr_checks_failed");
  });
});

describe("git=github adapter — pr_create and pr_add_comment read gh's printed URL (golden, KT-135)", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-git-github-pr-"));
    const bin = join(root, "bin");
    spawnSync("mkdir", ["-p", bin]);
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${join(root, "argv.log")}"\nprintf '%s' "$GH_STUB_OUT"\nexit "\${GH_STUB_RC:-0}"\n`);
    chmodSync(join(bin, "gh"), 0o755);
    env = { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000042" };
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  const call = async (fn: string, args: string[], out: string, rc = 0) =>
    (await callAdapter({ category: "git", impl: "github", fn, args, repoRoot: root, env: { ...env, GH_STUB_OUT: out, GH_STUB_RC: String(rc) } })).parsed as Record<string, unknown>;

  it("pr_create reports the number and URL gh prints, and never passes --json", async () => {
    const r = await call("tera_git_pr_create", ["main", "tera/X-1", "X-1: t", "b"], "Warning: 1 uncommitted change\nhttps://github.com/o/r/pull/17\n");
    assert.deepEqual(r, { ok: true, operation: "pr_create", pr_number: 17, url: "https://github.com/o/r/pull/17" });
    assert.doesNotMatch(readFileSync(join(root, "argv.log"), "utf8"), /pr create.*--json/);
  });

  it("pr_create keeps a multi-line gh error as parseable JSON", async () => {
    const r = await call("tera_git_pr_create", ["main", "tera/X-1", "t", "b"], 'pull request create failed:\nGraphQL: "No commits between main and tera/X-1"', 1);
    assert.equal(r["reason"], "gh_pr_create_failed");
    assert.match(String(r["detail"]), /No commits between/);
  });

  it("pr_update_body replaces the description with gh pr edit and reports the PR (KT-180)", async () => {
    const r = await call("tera_git_pr_update_body", ["17", "## Report\n\nCertified"], "https://github.com/o/r/pull/17\n");
    assert.deepEqual(r, { ok: true, operation: "pr_update_body", pr_number: 17 });
    assert.match(readFileSync(join(root, "argv.log"), "utf8"), /pr edit 17 --body ## Report/);
  });

  it("pr_update_body keeps gh's error typed and parseable", async () => {
    const r = await call("tera_git_pr_update_body", ["17", "x"], "GraphQL: Could not resolve to a PullRequest\nwith the number of 17", 1);
    assert.deepEqual([r["ok"], r["reason"], r["operation"]], [false, "gh_pr_edit_failed", "pr_update_body"]);
    assert.match(String(r["detail"]), /Could not resolve/);
  });

  it("pr_add_comment reports the comment URL gh prints", async () => {
    const r = await call("tera_git_pr_add_comment", ["17", "hello"], "https://github.com/o/r/pull/17#issuecomment-9\n");
    assert.deepEqual(r, { ok: true, operation: "pr_add_comment", pr_number: 17, url: "https://github.com/o/r/pull/17#issuecomment-9" });
  });
});
