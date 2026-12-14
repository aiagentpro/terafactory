// ADR-062: the loop commits an attempt's work. Real git in a temp repo —
// clean tree, every change kind, the identity fallback, and git's own failure.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { agentAuthor, commitAttempt, foldAttempts } from "../../cli/src/loop/attempt-commit.ts";

// Isolates each repo from the developer's own ~/.gitconfig so identity is exactly what the test sets.
const ISOLATED = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: ISOLATED }).stdout.trim();
}

function withRepo(identity: boolean, body: (repo: string) => void): void {
  const repo = mkdtempSync(join(tmpdir(), "tera-commit-"));
  const saved = { global: process.env["GIT_CONFIG_GLOBAL"], nosystem: process.env["GIT_CONFIG_NOSYSTEM"] };
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  try {
    git(repo, "init", "-q", "-b", "main");
    if (identity) {
      git(repo, "config", "user.name", "Dev");
      git(repo, "config", "user.email", "dev@example.test");
    }
    writeFileSync(join(repo, "keep.txt"), "keep\n");
    writeFileSync(join(repo, "gone.txt"), "gone\n");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=Base", "-c", "user.email=base@example.test", "commit", "-q", "-m", "base");
    body(repo);
  } finally {
    for (const [key, value] of [["GIT_CONFIG_GLOBAL", saved.global], ["GIT_CONFIG_NOSYSTEM", saved.nosystem]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(repo, { recursive: true, force: true });
  }
}

describe("commitAttempt (ADR-062)", () => {
  it("does nothing on a clean worktree", () => {
    withRepo(true, (repo) => {
      assert.deepEqual(commitAttempt(repo, "U-1: x (attempt 1)"), { kind: "clean" });
      assert.equal(git(repo, "rev-list", "--count", "HEAD"), "1");
    });
  });

  it("commits modified, untracked and deleted files together, with the given message and the repository's identity", () => {
    withRepo(true, (repo) => {
      writeFileSync(join(repo, "keep.txt"), "changed\n");
      writeFileSync(join(repo, "new.txt"), "new\n");
      unlinkSync(join(repo, "gone.txt"));
      const result = commitAttempt(repo, "U-1: x (attempt 1)");
      assert.equal(result.kind, "committed");
      if (result.kind === "committed") assert.equal(result.sha, git(repo, "rev-parse", "HEAD"));
      assert.equal(git(repo, "log", "-1", "--format=%s|%an <%ae>"), "U-1: x (attempt 1)|Dev <dev@example.test>");
      assert.deepEqual(git(repo, "show", "--name-status", "--format=", "HEAD").split("\n").sort(), ["A\tnew.txt", "D\tgone.txt", "M\tkeep.txt"]);
      assert.equal(git(repo, "status", "--porcelain"), "");
    });
  });

  it("falls back to terafactory's identity only where the repository configures none", () => {
    withRepo(false, (repo) => {
      writeFileSync(join(repo, "new.txt"), "new\n");
      assert.equal(commitAttempt(repo, "U-2: y (attempt 1)").kind, "committed");
      assert.equal(git(repo, "log", "-1", "--format=%an <%ae>"), "terafactory <terafactory@localhost>");
    });
  });

  it("credits the agent as author while the repository stays committer (KT-140)", () => {
    withRepo(true, (repo) => {
      writeFileSync(join(repo, "new.txt"), "new\n");
      assert.equal(commitAttempt(repo, "U-4: w (attempt 1)", agentAuthor("claude-code")).kind, "committed");
      assert.equal(git(repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>"), "claude-code (terafactory) <claude-code@agents.terafactory.invalid>|Dev <dev@example.test>");
      assert.equal(agentAuthor("weird agent/name"), "weird-agent-name (terafactory) <weird-agent-name@agents.terafactory.invalid>");
    });
  });

  it("returns git's own reason instead of throwing when git cannot run there", () => {
    const notARepo = mkdtempSync(join(tmpdir(), "tera-commit-none-"));
    try {
      const result = commitAttempt(notARepo, "U-3: z (attempt 1)");
      assert.equal(result.kind, "failed");
      if (result.kind === "failed") assert.match(result.detail, /^git status failed: .*not a git repository/i);
    } finally {
      rmSync(notARepo, { recursive: true, force: true });
    }
  });
});

// an attempt a gate failed (a secret it committed) is never in what is published, only the verified tree.
describe("foldAttempts (KT-811)", () => {
  const TOKEN = ["sk", "live", "x9Qm2Lp7Rt4Vw8Zn3Bc6"].join("_");
  const attempt = (repo: string, file: string, text: string, n: number): string => {
    writeFileSync(join(repo, file), text);
    const c = commitAttempt(repo, `U-1: portal token (attempt ${n})`, agentAuthor("claude-code"));
    assert.equal(c.kind, "committed");
    return (c as { sha: string }).sha;
  };

  it("folds a unit's attempts into one commit on its base, with the last attempt's tree, message and author, keeping each attempt on the machine", () => {
    withRepo(true, (repo) => {
      const base = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-q", "-b", "tera/U-1");
      const first = attempt(repo, "spec.rb", `TOKEN = "${TOKEN}"\n`, 1);
      const second = attempt(repo, "spec.rb", "TOKEN = build_token\n", 2);
      const tree = git(repo, "rev-parse", "HEAD^{tree}");
      const folded = foldAttempts(repo, "U-1", "tera/U-1", "main");
      assert.equal(folded.kind, "folded");
      assert.deepEqual([git(repo, "rev-parse", "HEAD^"), git(repo, "rev-parse", "HEAD^{tree}"), git(repo, "rev-list", "--count", `${base}..HEAD`)], [base, tree, "1"], "one commit on the base, the verified tree");
      assert.deepEqual([git(repo, "log", "-1", "--format=%s|%an", "HEAD")], ["U-1: portal token (attempt 2)|claude-code (terafactory)"]);
      assert.ok(!git(repo, "log", "-p", "HEAD").includes(TOKEN), "the caught secret is in no commit the branch holds");
      assert.deepEqual(folded.kind === "folded" ? [...folded.kept].sort() : [], [first, second].sort());
      assert.equal(git(repo, "rev-parse", `refs/terafactory/attempts/U-1/${first}`), first, "kept locally for provenance");
      assert.equal(git(repo, "status", "--porcelain"), "", "the worktree is as it was");
    });
  });

  it("folds onto what was last published, so the next push is a fast-forward of it", () => {
    withRepo(true, (repo) => {
      git(repo, "checkout", "-q", "-b", "tera/U-1");
      attempt(repo, "a.txt", "one\n", 1);
      const published = git(repo, "rev-parse", "HEAD");
      git(repo, "update-ref", "refs/remotes/origin/tera/U-1", published);
      attempt(repo, "a.txt", `two ${TOKEN}\n`, 2);
      attempt(repo, "a.txt", "three\n", 3);
      assert.equal(foldAttempts(repo, "U-1", "tera/U-1", "main").kind, "folded");
      assert.deepEqual([git(repo, "rev-parse", "HEAD^"), git(repo, "rev-list", "--count", `${published}..HEAD`)], [published, "1"]);
      assert.ok(!git(repo, "log", "-p", "HEAD").includes(TOKEN));
    });
  });

  it("leaves one commit, or a history with a merge in it, as it is", () => {
    withRepo(true, (repo) => {
      git(repo, "checkout", "-q", "-b", "tera/U-1");
      attempt(repo, "a.txt", "one\n", 1);
      const head = git(repo, "rev-parse", "HEAD");
      assert.deepEqual(foldAttempts(repo, "U-1", "tera/U-1", "main"), { kind: "unchanged" });
      assert.equal(git(repo, "rev-parse", "HEAD"), head);
      git(repo, "checkout", "-q", "main");
      writeFileSync(join(repo, "b.txt"), "base moved\n");
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "base moved");
      git(repo, "checkout", "-q", "tera/U-1");
      git(repo, "merge", "-q", "--no-edit", "main");
      attempt(repo, "a.txt", "two\n", 2);
      const merged = git(repo, "rev-parse", "HEAD");
      assert.deepEqual(foldAttempts(repo, "U-1", "tera/U-1", head), { kind: "unchanged" });
      assert.equal(git(repo, "rev-parse", "HEAD"), merged);
    });
  });
});
