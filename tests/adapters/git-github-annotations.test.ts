// ADR-097 (golden): tera_git_check_run_annotations returns the host's notes on
// a check run, which say why a failed job has no log (QA: GitHub never started
// it for the account's spending limit). A stub gh on PATH plays GitHub.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ADAPTER = resolve(import.meta.dirname, "../../factory/adapters/git/github.sh");

// gh stub: answers the annotations call with $STUB_NOTES as gh's --jq would leave it, fails on anything else.
const GH = `#!/usr/bin/env bash
case "$*" in
  *check-runs/*/annotations*) [ -n "\${STUB_NOTES:-}" ] && printf '%s' "$STUB_NOTES" || { echo "HTTP 404: Not Found" >&2; exit 1; } ;;
  *) exit 1 ;;
esac
`;

function call(notes: string | null): { status: number | null; json: Record<string, unknown> } {
  const root = mkdtempSync(join(tmpdir(), "tera-gh-notes-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH);
    chmodSync(join(bin, "gh"), 0o755);
    const env: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env["PATH"]}`, HOME: root, GH_TOKEN: "stub", GH_REPO: "o/r", ...(notes !== null ? { STUB_NOTES: notes } : {}) };
    const r = spawnSync("bash", [ADAPTER, "tera_git_check_run_annotations", "116754316275"], { env, cwd: root, encoding: "utf8" });
    return { status: r.status, json: JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown> };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("git=github adapter — a check run's annotations (ADR-097, golden)", () => {
  it("returns the host's notes with their level", () => {
    const notes = JSON.stringify([{ level: "failure", message: "The job was not started because recent account payments have failed or your spending limit needs to be increased." }]);
    const r = call(notes);
    assert.equal(r.status, 0);
    assert.deepEqual(r.json, { ok: true, operation: "check_run_annotations", check_run_id: 116754316275, annotations: JSON.parse(notes) });
  });

  it("returns a typed failure, with gh's words, when the host refuses", () => {
    const r = call(null);
    assert.equal(r.status, 1);
    assert.equal(r.json["ok"], false);
    assert.equal(r.json["reason"], "gh_api_failed");
    assert.match(String(r.json["detail"]), /404/);
  });
});
