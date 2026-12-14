// Unit tests for the jira.sh logical-issue-type translation.
//
// These tests exercise `_jira_resolve_issue_type` in isolation by sourcing
// the adapter and invoking the helper directly. They never make a real HTTP
// call. Real Jira integration tests live in tests/integration/ and are
// gated by env credentials.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TERAFACTORY_ROOT = resolve(__dirname, "../..");

const JIRA_SH = resolve(TERAFACTORY_ROOT, "factory/adapters/tracker/jira.sh");

function resolveType(logical: string, env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync(
    "bash",
    [
      "-c",
      // Source the adapter in a subshell so set -e doesn't kill us, then
      // call the private helper. stderr discarded (we only care about stdout).
      `source "${JIRA_SH}" 2>/dev/null; _jira_resolve_issue_type "${logical}"`,
    ],
    { env: { ...process.env, ...env }, encoding: "utf8" },
  );
  return result.stdout.trim();
}

describe("jira.sh — _jira_resolve_issue_type", () => {
  it("returns Jira default names when env vars are unset", () => {
    // Strip any inherited TERA_TRACKER_TYPE_* so we test the fallback.
    const cleanEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith("TERA_TRACKER_TYPE_")) cleanEnv[k] = v;
    }
    assert.equal(spawnSync(
      "bash",
      ["-c", `source "${JIRA_SH}" 2>/dev/null; _jira_resolve_issue_type epic`],
      { env: cleanEnv, encoding: "utf8" },
    ).stdout.trim(), "Epic");
    assert.equal(resolveType("story", { TERA_TRACKER_TYPE_STORY: undefined }), "Story");
  });

  it("uses TERA_TRACKER_TYPE_* env vars when set", () => {
    assert.equal(resolveType("epic", { TERA_TRACKER_TYPE_EPIC: "Initiative" }), "Initiative");
    assert.equal(resolveType("story", { TERA_TRACKER_TYPE_STORY: "User Story" }), "User Story");
    assert.equal(resolveType("bug", { TERA_TRACKER_TYPE_BUG: "Defect" }), "Defect");
    assert.equal(resolveType("test", { TERA_TRACKER_TYPE_TEST: "Test Case" }), "Test Case");
    assert.equal(resolveType("task", { TERA_TRACKER_TYPE_TASK: "Chore" }), "Chore");
  });

  it("passes through unknown logical names verbatim (backward-compat)", () => {
    // Old code paths and CLI surface that already pass actual Jira names
    // (e.g. "Epic", "Story") must still work.
    assert.equal(resolveType("Epic"), "Epic");
    assert.equal(resolveType("CustomType"), "CustomType");
  });

  it("handles names that contain spaces", () => {
    assert.equal(
      resolveType("story", { TERA_TRACKER_TYPE_STORY: "User Story" }),
      "User Story",
    );
  });
});
