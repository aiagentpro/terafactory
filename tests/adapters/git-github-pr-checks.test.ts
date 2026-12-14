// (golden): tera_git_pr_checks with the commit just pushed reports
// nothing, "stale":true, while the pull request still shows its previous head,
// whose checks are not the pushed commit's (ACQA-124 on QA: a fixed commit was
// sent back for its predecessor's lint failure 3 seconds after the push). A stub
// gh on PATH plays GitHub (no network, no account).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ADAPTER = resolve(import.meta.dirname, "../../factory/adapters/git/github.sh");
const OLD = "c88464aae2c67610143887ba708f9c4b0e0aca03";
const NEW = "a9a887bb430e8290828b4de8b8fd64843144e2e9";

// gh stub: the PR's head is $STUB_HEAD; its checks are the previous head's failing lint.
const GH = `#!/usr/bin/env bash
case "$1 $2" in
  "pr view") [ -n "\${STUB_VIEW_FAIL:-}" ] && { echo "HTTP 502" >&2; exit 1; }; echo "$STUB_HEAD" ;;
  "pr checks") echo '[{"name":"python-checks","state":"fail","link":"https://ci/1"}]'; exit 1 ;;
  *) exit 1 ;;
esac
`;

function call(args: string[], env: Record<string, string>): Record<string, unknown> {
  const root = mkdtempSync(join(tmpdir(), "tera-gh-checks-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH);
    chmodSync(join(bin, "gh"), 0o755);
    const r = spawnSync("bash", [ADAPTER, "tera_git_pr_checks", ...args], { env: { PATH: `${bin}:${process.env["PATH"]}`, HOME: root, GH_TOKEN: "stub", GH_REPO: "o/r", ...env }, cwd: root, encoding: "utf8" });
    return JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("git=github adapter — PR checks of the commit pushed (KT-487, golden)", () => {
  it("reports no checks and stale while the PR still shows its previous head", () => {
    assert.deepEqual(call(["15", NEW], { STUB_HEAD: OLD }), { ok: true, operation: "pr_checks", pr_number: 15, checks: [], stale: true });
  });

  it("reports the checks once the PR shows the commit pushed, and as before when no commit is named", () => {
    const checks = [{ name: "python-checks", state: "fail", link: "https://ci/1" }];
    assert.deepEqual(call(["15", NEW], { STUB_HEAD: NEW }), { ok: true, operation: "pr_checks", pr_number: 15, checks });
    assert.deepEqual(call(["15"], { STUB_HEAD: OLD }), { ok: true, operation: "pr_checks", pr_number: 15, checks });
  });

  it("fails typed when GitHub cannot say which head the PR shows", () => {
    const r = call(["15", NEW], { STUB_HEAD: NEW, STUB_VIEW_FAIL: "1" });
    assert.equal(r["ok"], false);
    assert.equal(r["reason"], "gh_pr_view_failed");
  });
});

// ADR-097 (golden): a run cancelled for a newer one is reported cancelled, never failed, with the workflow that ran it.
describe("git=github adapter — cancelled runs and their workflow (ADR-097, golden)", () => {
  const RAW = '[{"name":"ci","bucket":"cancel","link":"https://ci/1","workflow":"CI"},{"name":"ci","bucket":"pass","link":"https://ci/2","workflow":"CI"},{"name":"bot","bucket":"pass","link":"https://ci/3","workflow":""}]';
  // gh stub that applies the adapter's own --jq to what GitHub returns.
  const JQ_GH = `#!/usr/bin/env bash
if [ "$1 $2" = "pr checks" ]; then
  while [ "$#" -gt 0 ]; do [ "$1" = "--jq" ] && { printf '%s' '${RAW}' | jq -c "$2"; exit 1; }; shift; done
fi
exit 1
`;
  it("maps cancel to cancelled and keeps the workflow where GitHub names one", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-gh-cancel-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "gh"), JQ_GH);
      chmodSync(join(bin, "gh"), 0o755);
      const r = spawnSync("bash", [ADAPTER, "tera_git_pr_checks", "15"], { env: { PATH: `${bin}:${process.env["PATH"]}`, HOME: root, GH_TOKEN: "stub", GH_REPO: "o/r" }, cwd: root, encoding: "utf8" });
      assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").pop()!), {
        ok: true, operation: "pr_checks", pr_number: 15,
        checks: [{ name: "ci", state: "cancelled", link: "https://ci/1", workflow: "CI" }, { name: "ci", state: "pass", link: "https://ci/2", workflow: "CI" }, { name: "bot", state: "pass", link: "https://ci/3" }],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
