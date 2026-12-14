// (golden): tera_git_check_run_log writes, beside the job's log, the
// output of the step that failed, read from GitHub Actions' log markers; a
// stub gh on PATH plays GitHub (no network, no account). A job's log ends with
// its service containers' teardown, which is never the failure.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ADAPTER = resolve(import.meta.dirname, "../../factory/adapters/git/github.sh");

// gh stub: serves $STUB_JOB_LOG for a job's logs, fails when it is unset.
const GH = `#!/usr/bin/env bash
case "$*" in
  *actions/jobs/*/logs*) [ -n "\${STUB_JOB_LOG:-}" ] && cat "$STUB_JOB_LOG" || exit 1 ;;
  *) exit 1 ;;
esac
`;

const T = "2026-10-12T19:22:50.6884637Z ";
const LINT_JOB = [
  "﻿" + T + "##[group]Run actions/checkout@v4", T + "##[endgroup]", T + "Syncing repository",
  T + "##[group]Run make lint", T + "make lint", T + "##[endgroup]", T + "poetry run ruff check api/",
  T + "api/utils/retry_after.py:51:93: UP017 [*] Use `datetime.UTC` alias", T + "##[error]api/utils/retry_after.py:51:93: UP017",
  T + "Found 6 errors.", T + "make: *** [Makefile:129: lint] Error 1", T + "##[error]Process completed with exit code 2.",
  T + "Post job cleanup.", T + "Print service container logs: postgres", T + " database system is shut down", T + "Stop and remove container: redis",
].join("\n");

function call(log: string | null, withFailure = true): { json: Record<string, unknown>; failure: string | null; full: boolean } {
  const root = mkdtempSync(join(tmpdir(), "tera-gh-step-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH);
    chmodSync(join(bin, "gh"), 0o755);
    const env: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env["PATH"]}`, HOME: root, GH_TOKEN: "stub", GH_REPO: "o/r" };
    if (log !== null) { writeFileSync(join(root, "job.log"), log); env["STUB_JOB_LOG"] = join(root, "job.log"); }
    const out = join(root, "log.txt"), failure = join(root, "failure.txt");
    const r = spawnSync("bash", [ADAPTER, "tera_git_check_run_log", "114970845138", out, ...(withFailure ? [failure] : [])], { env, cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return { json: JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>, failure: existsSync(failure) ? readFileSync(failure, "utf8") : null, full: existsSync(out) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("git=github adapter — the failed step of a CI job's log (KT-483, golden)", () => {
  it("writes the failed step from its Run header to its last error, timestamps dropped, and none of the teardown", () => {
    const r = call(LINT_JOB);
    assert.deepEqual(r.json, { ok: true, operation: "check_run_log", check_run_id: 114970845138, available: true, failure: true });
    assert.ok(r.full, "the whole log is still written: it is the evidence");
    assert.equal(r.failure, ["##[group]Run make lint", "make lint", "##[endgroup]", "poetry run ruff check api/", "api/utils/retry_after.py:51:93: UP017 [*] Use `datetime.UTC` alias", "##[error]api/utils/retry_after.py:51:93: UP017", "Found 6 errors.", "make: *** [Makefile:129: lint] Error 1", "##[error]Process completed with exit code 2.", ""].join("\n"));
  });

  it("takes everything before the first error when the log marks no steps", () => {
    const r = call([T + "building", T + "ld: symbol not found", T + "##[error]Process completed with exit code 1.", T + "Stop and remove container: redis"].join("\n"));
    assert.equal(r.failure, "building\nld: symbol not found\n##[error]Process completed with exit code 1.\n");
  });

  it("reports failure:false and writes nothing when the log has no error line, or when no failure path is asked for", () => {
    const quiet = call([T + "##[group]Run make test", T + "ok"].join("\n"));
    assert.equal(quiet.json["failure"], false);
    assert.equal(quiet.failure, null);
    const unasked = call(LINT_JOB, false);
    assert.equal(unasked.json["failure"], false);
  });

  it("reports available:false and failure:false when GitHub serves no log", () => {
    const r = call(null);
    assert.deepEqual(r.json, { ok: true, operation: "check_run_log", check_run_id: 114970845138, available: false, failure: false });
    assert.equal(r.failure, null);
  });
});
