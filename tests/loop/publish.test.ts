// W3-RUNNER-006. Real subprocess calls through the actual
// adapter loader (cli/src/adapters/loader.ts) against a fake git adapter
// script (tests/loop/fixtures/factory/adapters/git/fake.sh) — proves the
// publish orchestration's idempotency logic (list-then-create, never a
// duplicate PR) without a real git host, and the real `none` adapter for
// the "no PR system" skip path (that adapter's actual shipped behavior).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { publishAttempt, GitPublishError } from "../../cli/src/loop/publish.ts";

const FAKE_ADAPTER_ROOT = resolve(import.meta.dirname, "fixtures");

function initRepo(): string {
  const repoRoot = mkdtempSync(join(tmpdir(), "tera-publish-"));
  spawnSync("git", ["init"], { cwd: repoRoot });
  spawnSync("git", ["config", "user.email", "ci@test"], { cwd: repoRoot });
  spawnSync("git", ["config", "user.name", "CI"], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "agentic.config.yaml"), "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  return repoRoot;
}

describe("publishAttempt — push + idempotent PR open/find (W3-RUNNER-006)", () => {
  it("creates a new PR when none exists for the branch yet", async () => {
    const repoRoot = initRepo();
    const result = await publishAttempt({
      repoRoot,
      gitImpl: "fake",
      branch: "unit/KT-200",
      base: "main",
      title: "KT-200: fix the thing",
      body: "closes KT-200",
      env: { ...process.env, FAKE_NEW_PR_NUMBER: "7", FAKE_NEW_PR_URL: "http://example.com/pr/7" },
      terafactoryRoot: FAKE_ADAPTER_ROOT,
    });
    assert.equal(result.pushed, true);
    assert.equal(result.skipped, false);
    assert.equal(result.created, true);
    assert.equal(result.prNumber, 7);
    assert.equal(result.prUrl, "http://example.com/pr/7");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("finds the existing open PR instead of creating a duplicate (retry after a crash)", async () => {
    const repoRoot = initRepo();
    const result = await publishAttempt({
      repoRoot,
      gitImpl: "fake",
      branch: "unit/KT-201",
      base: "main",
      title: "KT-201: fix the other thing",
      body: "closes KT-201",
      env: { ...process.env, FAKE_EXISTING_PR_NUMBER: "13", FAKE_EXISTING_PR_URL: "http://example.com/pr/13" },
      terafactoryRoot: FAKE_ADAPTER_ROOT,
    });
    assert.equal(result.pushed, true);
    assert.equal(result.skipped, false);
    assert.equal(result.created, false, "must not create a duplicate PR when one already exists");
    assert.equal(result.prNumber, 13);
    assert.equal(result.prUrl, "http://example.com/pr/13");
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("skips PR logic entirely when the host reports not_configured (git=none)", async () => {
    const repoRoot = initRepo();
    const result = await publishAttempt({
      repoRoot,
      gitImpl: "fake",
      branch: "unit/KT-202",
      base: "main",
      title: "KT-202",
      body: "closes KT-202",
      env: { ...process.env, FAKE_NOT_CONFIGURED: "1" },
      terafactoryRoot: FAKE_ADAPTER_ROOT,
    });
    assert.equal(result.pushed, true);
    assert.equal(result.skipped, true);
    assert.equal(result.created, false);
    assert.equal(result.prNumber, undefined);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("really is a no-op skip against the real (shipped) git=none adapter, not just the fake", async () => {
    const repoRoot = initRepo();
    const result = await publishAttempt({
      repoRoot,
      gitImpl: "none",
      branch: "unit/KT-203",
      base: "main",
      title: "KT-203",
      body: "closes KT-203",
    });
    assert.equal(result.pushed, true);
    assert.equal(result.skipped, true);
    assert.equal(result.created, false);
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("throws a typed GitPublishError when the push itself fails", async () => {
    const repoRoot = initRepo();
    await assert.rejects(
      () =>
        publishAttempt({
          repoRoot,
          gitImpl: "fake",
          branch: "unit/KT-204",
          base: "main",
          title: "KT-204",
          body: "closes KT-204",
          env: { ...process.env, FAKE_PUSH_FAIL: "1" },
          terafactoryRoot: FAKE_ADAPTER_ROOT,
        }),
      (err: unknown) => {
        assert.ok(err instanceof GitPublishError);
        assert.equal(err.reason, "git_push_failed");
        assert.equal(err.operation, "tera_git_branch_push");
        assert.match(err.message, /remote rejected\] unit\/KT-204 .*workflows permission/, "git's own words say why");
        assert.ok(!err.message.includes("ghp_" + "N".repeat(36)), "redacted");
        return true;
      },
    );
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it("throws a typed GitPublishError when PR creation fails", async () => {
    const repoRoot = initRepo();
    await assert.rejects(
      () =>
        publishAttempt({
          repoRoot,
          gitImpl: "fake",
          branch: "unit/KT-205",
          base: "main",
          title: "KT-205",
          body: "closes KT-205",
          env: { ...process.env, FAKE_CREATE_FAIL: "1" },
          terafactoryRoot: FAKE_ADAPTER_ROOT,
        }),
      (err: unknown) => {
        assert.ok(err instanceof GitPublishError);
        assert.equal(err.reason, "gh_pr_create_failed");
        assert.equal(err.operation, "tera_git_pr_create");
        return true;
      },
    );
    rmSync(repoRoot, { recursive: true, force: true });
  });

  // QA, tera-demo-boutique #1: a second pass of the unit found tera/1 left on the host by the first (its PR closed),
  // and the push was refused as not a fast-forward, stopping a unit whose every check had passed.
  describe("a unit's branch left from an earlier pass (ADR-095)", () => {
    const diverged = (): { repoRoot: string; leftover: string } => {
      const origin = mkdtempSync(join(tmpdir(), "tera-publish-origin-"));
      spawnSync("git", ["init", "--bare", "-b", "main"], { cwd: origin });
      const repoRoot = initRepo();
      const g = (...args: string[]) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
      g("remote", "add", "origin", origin);
      g("checkout", "-b", "main");
      g("commit", "--allow-empty", "-m", "base");
      g("push", "origin", "main");
      g("checkout", "-b", "tera/1");
      g("commit", "--allow-empty", "-m", "first pass");
      g("push", "origin", "tera/1");
      const leftover = g("rev-parse", "HEAD");
      g("reset", "--hard", "main");
      g("commit", "--allow-empty", "-m", "second pass");
      return { repoRoot, leftover };
    };
    const remoteHead = (repoRoot: string) => spawnSync("git", ["ls-remote", "origin", "refs/heads/tera/1"], { cwd: repoRoot, encoding: "utf8" }).stdout.split(/\s/)[0];

    it("replaces it, on a lease on what it holds, when no open PR uses it", async () => {
      const { repoRoot, leftover } = diverged();
      const local = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).stdout.trim();
      assert.notEqual(remoteHead(repoRoot), local);
      assert.equal(remoteHead(repoRoot), leftover);
      const result = await publishAttempt({ repoRoot, gitImpl: "fake", branch: "tera/1", base: "main", title: "1", body: "closes 1", env: { ...process.env, FAKE_REAL_PUSH: "1" }, terafactoryRoot: FAKE_ADAPTER_ROOT });
      assert.equal(result.created, true);
      assert.equal(remoteHead(repoRoot), local, "the second pass's commit is on the host");
    });

    it("keeps it, and stops, when an open PR uses it", async () => {
      const { repoRoot, leftover } = diverged();
      await assert.rejects(
        () => publishAttempt({ repoRoot, gitImpl: "fake", branch: "tera/1", base: "main", title: "1", body: "closes 1", env: { ...process.env, FAKE_REAL_PUSH: "1", FAKE_EXISTING_PR_NUMBER: "3" }, terafactoryRoot: FAKE_ADAPTER_ROOT }),
        (err: unknown) => err instanceof GitPublishError && err.reason === "git_push_failed",
      );
      assert.equal(remoteHead(repoRoot), leftover, "the open PR's branch is untouched");
    });
  });
});
