// (golden): tera_git_commit_statuses returns the newest status each
// context reported for a commit, the way Jenkins, CircleCI and Azure DevOps
// report to GitHub; none.sh is not configured. A stub gh on PATH plays GitHub.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ADAPTERS = resolve(import.meta.dirname, "../../factory/adapters/git");

// gh stub: answers the combined status call with $STUB_STATUSES as gh's --jq leaves it, one object a line; fails on anything else.
const GH = `#!/usr/bin/env bash
case "$*" in
  *commits/*/status*) [ -n "\${STUB_STATUSES:-}" ] && printf '%s' "$STUB_STATUSES" || { echo "HTTP 403: Resource not accessible by integration" >&2; exit 1; } ;;
  *) exit 1 ;;
esac
`;

function call(impl: string, statuses: string | null): { status: number | null; json: Record<string, unknown> } {
  const root = mkdtempSync(join(tmpdir(), "tera-gh-statuses-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH);
    chmodSync(join(bin, "gh"), 0o755);
    const env: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env["PATH"]}`, HOME: root, GH_TOKEN: "stub", GH_REPO: "o/r", ...(statuses !== null ? { STUB_STATUSES: statuses } : {}) };
    const r = spawnSync("bash", [join(ADAPTERS, `${impl}.sh`), "tera_git_commit_statuses", "abc1234"], { env, cwd: root, encoding: "utf8" });
    return { status: r.status, json: JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown> };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("git adapters — a commit's statuses (KT-745, golden)", () => {
  it("returns each context's newest status as the host holds it", () => {
    const lines = [
      { context: "continuous-integration/jenkins/branch", state: "failure", description: "This commit cannot be built", target_url: "https://ci.example.test/job/1", updated_at: "2026-11-02T10:00:00Z" },
      { context: "ci/azure-devops", state: "success", description: "Build succeeded", target_url: null, updated_at: "2026-11-02T10:01:00Z" },
    ];
    const r = call("github", lines.map((l) => JSON.stringify(l)).join("\n"));
    assert.equal(r.status, 0);
    assert.deepEqual(r.json, { ok: true, operation: "commit_statuses", commit: "abc1234", statuses: lines });
  });

  it("returns an empty list for a commit with no status", () => {
    assert.deepEqual(call("github", "\n").json, { ok: true, operation: "commit_statuses", commit: "abc1234", statuses: [] });
  });

  it("returns a typed failure, with gh's words, when the host refuses", () => {
    const r = call("github", null);
    assert.equal(r.status, 1);
    assert.deepEqual([r.json["ok"], r.json["reason"], r.json["operation"]], [false, "gh_statuses_failed", "commit_statuses"]);
    assert.match(String(r.json["detail"]), /403/);
  });

  it("is not configured on git=none", () => {
    assert.deepEqual(call("none", null).json, { ok: false, reason: "not_configured", operation: "commit_statuses" });
  });
});
