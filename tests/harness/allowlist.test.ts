// W3-RUNNER-004. Unit tests for the checkable per-attempt
// command/path/network allowlist (cli/src/harness/allowlist.ts) — the
// end-to-end "does a real client actually decline+audit a violation"
// proof lives in codex-client.test.ts and acp-client.test.ts.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCommandExecution, checkFileChange } from "../../cli/src/harness/allowlist.ts";

const POLICY = { worktree: "/repo/worktrees/unit-1", networkAccess: false };

describe("checkCommandExecution", () => {
  it("allows a command whose cwd is inside the worktree", () => {
    assert.equal(checkCommandExecution(POLICY, ["echo", "hi"], "/repo/worktrees/unit-1/src"), null);
  });

  it("flags a command whose cwd is outside the worktree", () => {
    const violation = checkCommandExecution(POLICY, ["echo", "hi"], "/etc");
    assert.equal(violation?.kind, "path_outside_worktree");
  });

  it("flags a network-touching command when networkAccess is disabled", () => {
    const violation = checkCommandExecution(POLICY, ["curl", "http://evil.example"]);
    assert.equal(violation?.kind, "network_command_while_disabled");
  });

  it("allows a network-touching command when networkAccess is enabled", () => {
    const violation = checkCommandExecution({ ...POLICY, networkAccess: true }, ["curl", "http://evil.example"]);
    assert.equal(violation, null);
  });

  it("flags a git clone/fetch/pull over http(s) even though git itself is not network-only", () => {
    const violation = checkCommandExecution(POLICY, ["git", "clone", "https://example.com/repo.git"]);
    assert.equal(violation?.kind, "network_command_while_disabled");
  });

  it("allows a non-network git command", () => {
    assert.equal(checkCommandExecution(POLICY, ["git", "status"]), null);
  });

  it("allows a command with no cwd given", () => {
    assert.equal(checkCommandExecution(POLICY, ["echo", "hi"]), null);
  });
});

describe("checkFileChange", () => {
  it("allows a path inside the worktree", () => {
    assert.equal(checkFileChange(POLICY, "src/index.ts"), null);
  });

  it("flags an absolute path outside the worktree", () => {
    const violation = checkFileChange(POLICY, "/etc/passwd");
    assert.equal(violation?.kind, "path_outside_worktree");
  });

  it("flags a relative escape (../) out of the worktree", () => {
    const violation = checkFileChange(POLICY, "../../etc/passwd");
    assert.equal(violation?.kind, "path_outside_worktree");
  });

  // a real agent reports resolved paths (/private/var/...) for a worktree the loop knows by its symlinked spelling (/var/...).
  it("treats a symlinked spelling of the worktree as the worktree, including a file not created yet", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-allowlist-"));
    try {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "link"));
      const policy = { worktree: join(root, "link"), networkAccess: false };
      assert.equal(checkFileChange(policy, join(realpathSync(root), "real", "src", "new.ts")), null);
      assert.equal(checkCommandExecution(policy, ["npm", "test"], join(realpathSync(root), "real")), null);
      assert.equal(checkFileChange(policy, join(realpathSync(root), "elsewhere.ts"))?.kind, "path_outside_worktree");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
