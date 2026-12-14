// A fresh ticket starts from the default branch as the host has it (testbed
// AW-108, 2026-10-03): pull requests merged on the host left the local `dev`
// three merges behind while the checkout sat on a policy branch, and the next
// ticket was built on old code, conflicted, and its pull request got no CI.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { syncBaseWithHost } from "../../cli/src/loop/base-sync.ts";

const FETCH_MS = 30_000;
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=T", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A host repository, a clone of it, and a way to merge on the host. */
function setUp() {
  const dir = mkdtempSync(join(tmpdir(), "tera-base-sync-"));
  const host = join(dir, "host");
  const clone = join(dir, "clone");
  git(dir, "init", "-q", "-b", "dev", host);
  writeFileSync(join(host, "a.txt"), "1\n");
  git(host, "add", "-A");
  git(host, "commit", "-qm", "one");
  git(dir, "clone", "-q", host, clone);
  const mergeOnHost = (n: string) => { writeFileSync(join(host, "a.txt"), `${n}\n`); git(host, "commit", "-qam", n); return git(host, "rev-parse", "HEAD"); };
  return { dir, host, clone, mergeOnHost, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("a fresh ticket's base (testbed AW-108)", () => {
  it("fast-forwards the local default branch to the host's while the checkout is on another branch, leaving that branch alone", () => {
    const f = setUp();
    try {
      git(f.clone, "checkout", "-q", "-b", "tera/policy-20261003-090223");
      const merged = f.mergeOnHost("two");
      const synced = syncBaseWithHost(f.clone, "dev", FETCH_MS);
      assert.equal(synced.kind, "fast_forwarded");
      assert.equal(git(f.clone, "rev-parse", "dev"), merged);
      assert.equal(git(f.clone, "branch", "--show-current"), "tera/policy-20261003-090223", "the checkout stays where it is");
      assert.deepEqual(syncBaseWithHost(f.clone, "dev", FETCH_MS), { kind: "current" });
    } finally {
      f.cleanup();
    }
  });

  it("moves the working tree with it when the default branch is checked out", () => {
    const f = setUp();
    try {
      const merged = f.mergeOnHost("two");
      assert.equal(syncBaseWithHost(f.clone, "dev", FETCH_MS).kind, "fast_forwarded");
      assert.equal(git(f.clone, "rev-parse", "HEAD"), merged);
      assert.equal(git(f.clone, "show", "HEAD:a.txt"), "two");
    } finally {
      f.cleanup();
    }
  });

  it("never moves a local branch with commits the host does not have, and fails rather than overwrite local edits", () => {
    const f = setUp();
    try {
      writeFileSync(join(f.clone, "b.txt"), "mine\n");
      git(f.clone, "add", "-A");
      git(f.clone, "commit", "-qm", "local work");
      const mine = git(f.clone, "rev-parse", "HEAD");
      f.mergeOnHost("two");
      assert.deepEqual(syncBaseWithHost(f.clone, "dev", FETCH_MS), { kind: "diverged" });
      assert.equal(git(f.clone, "rev-parse", "dev"), mine);

      const g = setUp();
      try {
        writeFileSync(join(g.clone, "a.txt"), "edited, not committed\n");
        g.mergeOnHost("two");
        const synced = syncBaseWithHost(g.clone, "dev", FETCH_MS);
        assert.equal(synced.kind, "failed");
        assert.equal(git(g.clone, "status", "--porcelain"), "M a.txt", "the person's edit is untouched");
      } finally {
        g.cleanup();
      }
    } finally {
      f.cleanup();
    }
  });

  it("does nothing without an origin remote", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-base-sync-local-"));
    try {
      git(dir, "init", "-q", "-b", "dev");
      assert.deepEqual(syncBaseWithHost(dir, "dev", FETCH_MS), { kind: "current" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
