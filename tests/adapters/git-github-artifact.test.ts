// Golden tests for tera_git_run_artifact (ADR-066 D7,
// factory/adapters/git/CONTRACT.md): a stub `gh` on PATH records its argv and
// writes or refuses the artifact; no network, no credentials.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

// Answers `gh run download <id> -n <name> -D <dir>` as $STUB_MODE says: ok writes the report, missing and broken fail.
const STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$ARGV_LOG"
case "$STUB_MODE" in
  ok) dir=""; while [ $# -gt 0 ]; do [ "$1" = "-D" ] && dir="$2"; shift; done; printf '<testsuite/>' > "$dir/test-results.xml" ;;
  missing) echo "no valid artifacts found to download" >&2; exit 1 ;;
  broken) echo "HTTP 502: Bad Gateway" >&2; exit 1 ;;
esac
`;

describe("git=github tera_git_run_artifact (golden)", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let argv: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-gh-artifact-"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "gh"), STUB);
    chmodSync(join(root, "bin", "gh"), 0o755);
    argv = join(root, "argv.log");
    env = { ...process.env, PATH: `${join(root, "bin")}:${process.env["PATH"]}`, ARGV_LOG: argv };
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const call = async (mode: string, detailsUrl: string, out: string) => {
    mkdirSync(out, { recursive: true });
    const r = await callAdapter({ category: "git", impl: "github", fn: "tera_git_run_artifact", args: [detailsUrl, "terafactory-report-ci", out], repoRoot: root, env: { ...env, STUB_MODE: mode } });
    return r.parsed as Record<string, unknown>;
  };

  it("downloads the artifact of the Actions run the check run belongs to", async () => {
    const out = join(root, "ok");
    assert.deepEqual(await call("ok", "https://github.com/o/r/actions/runs/4242/job/77", out), { ok: true, operation: "run_artifact", run_id: 4242, available: true });
    assert.equal(readFileSync(join(out, "test-results.xml"), "utf8"), "<testsuite/>");
    assert.match(readFileSync(argv, "utf8"), /^run download 4242 -n terafactory-report-ci -D /m);
  });

  it("answers available:false for a run without that artifact, or a check run that is not an Actions job", async () => {
    assert.deepEqual(await call("missing", "https://github.com/o/r/actions/runs/4242/job/77", join(root, "m")), { ok: true, operation: "run_artifact", run_id: 4242, available: false, detail: "the run has no artifact terafactory-report-ci" });
    assert.deepEqual(await call("ok", "https://ci.example/build/9", join(root, "n")), { ok: true, operation: "run_artifact", available: false, detail: "not an Actions run" });
    assert.equal(existsSync(join(root, "n", "test-results.xml")), false, "nothing is written");
  });

  it("fails typed when the host cannot be read", async () => {
    const r = await call("broken", "https://github.com/o/r/actions/runs/4242/job/77", join(root, "b"));
    assert.deepEqual([r["ok"], r["reason"], r["operation"]], [false, "gh_run_download_failed", "run_artifact"]);
    assert.match(String(r["detail"]), /502/);
  });

  it("is not_configured on the none adapter", async () => {
    const r = await callAdapter({ category: "git", impl: "none", fn: "tera_git_run_artifact", args: ["u", "a", root], repoRoot: root, env });
    assert.deepEqual(r.parsed, { ok: false, reason: "not_configured", operation: "run_artifact" });
  });
});
