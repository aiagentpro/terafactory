// Golden tests for test=schemathesis. The adapter read every run
// as ok, passed 0, failed 0: it threw away the exit status and stderr, its
// parse fell back to 0, and it called Schemathesis 3's `--base-url` and
// `--report-json`, which Schemathesis 4 does not take. Each report here is
// one Schemathesis 4.33.1 wrote against a real API; a stand-in on PATH
// replays it with the exit status the real run had.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { testReportFrom } from "../../cli/src/evidence/test-results.ts";

const FIXTURES = resolve(import.meta.dirname, "../fixtures/schemathesis");

type Result = { readonly ok: boolean; readonly reason?: string; readonly passed?: number; readonly failed?: number; readonly failing?: readonly string[]; readonly exit_code?: number; readonly detail?: string; readonly output_path?: string };

describe("test=schemathesis adapter (golden, KT-522)", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "tera-schemathesis-"));
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: test\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** A schemathesis that writes `report` (when given) where it is asked to, prints `said`, and exits with `status`; it records its arguments. */
  function standIn(report: string | null, status: number, said: string): void {
    const script = [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > "${join(root, "args")}"`,
      'out=""; prev=""; for a in "$@"; do [ "$prev" = "--report-junit-path" ] && out="$a"; prev="$a"; done',
      report ? `cp "${join(FIXTURES, report)}" "$out"` : ":",
      `printf '%s\\n' '${said.replace(/'/g, "'\\''")}'`,
      `exit ${status}`,
    ].join("\n");
    writeFileSync(join(root, "schemathesis"), `${script}\n`);
    chmodSync(join(root, "schemathesis"), 0o755);
  }

  const run = async (): Promise<Result> => {
    const out = join(root, "reports", "contract.xml");
    const r = await callAdapter({
      category: "test", impl: "schemathesis", fn: "tera_test_contract_run",
      args: [join(root, "openapi.yaml"), "http://127.0.0.1:8000", out], repoRoot: root,
      env: { ...process.env, PATH: `${root}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, TERA_TRACE_ID: "00000000-0000-4000-8000-000000000522" },
    });
    assert.equal(r.ok, true, "the adapter itself ran");
    return r.parsed as Result;
  };

  it("calls Schemathesis 4 as it is called now: --url, every check, a JUnit report where it was asked", async () => {
    standIn("pass.xml", 0, "1 passed");
    await run();
    const args = readFileSync(join(root, "args"), "utf8").trim().split("\n");
    assert.deepEqual(args.slice(0, 2), ["run", join(root, "openapi.yaml")]);
    for (const [flag, value] of [["--url", "http://127.0.0.1:8000"], ["--checks", "all"], ["--report", "junit"], ["--report-junit-path", join(root, "reports", "contract.xml")]]) {
      assert.equal(args[args.indexOf(flag!) + 1], value, flag);
    }
    assert.ok(!args.includes("--base-url") && !args.includes("--report-json"), "Schemathesis 3's flags are gone");
  });

  it("passes a run whose every operation held", async () => {
    standIn("pass.xml", 0, "1 passed");
    const r = await run();
    assert.deepEqual([r.ok, r.passed, r.failed, r.failing], [true, 1, 0, []]);
    assert.ok(existsSync(r.output_path!), "the JUnit report is where certification reads it");
  });

  it("counts and names the operations an API got wrong, from a run that exited 1", async () => {
    standIn("fail.xml", 1, "3 failures");
    const r = await run();
    assert.deepEqual([r.ok, r.passed, r.failed, r.failing], [true, 0, 1, ["GET /items"]]);
    const report = testReportFrom("junit-xml", readFileSync(r.output_path!, "utf8"));
    assert.deepEqual(report.status === "parsed" ? report.results.map((t) => [t.name, t.outcome]) : report, [["GET /items", "FAIL"]], "each operation a named test certification can read");
  });

  it("says the API could not be reached, never a pass, when every operation errored on the network", async () => {
    standIn("down.xml", 1, "Errors:\n  Network Error: 1");
    const r = await run();
    assert.deepEqual([r.ok, r.reason, r.exit_code], [false, "service_unreachable", 1]);
    assert.match(r.detail!, /Network Error/);
  });

  it("says the spec is invalid when it does not load (exit 2), with the tool's own words", async () => {
    standIn("badspec.xml", 2, "Failed to load specification from openapi.yaml");
    const r = await run();
    assert.deepEqual([r.ok, r.reason], [false, "spec_invalid"]);
    assert.match(r.detail!, /Failed to load specification/);
  });

  it("is never ok when the run crashed without a report, and keeps what it said with secrets taken out", async () => {
    const token = ["sk", "live", "0123456789abcdef0123"].join("_");
    standIn(null, 3, `Traceback: KeyError while sending Authorization: Bearer ${token}`);
    const r = await run();
    assert.deepEqual([r.ok, r.reason, r.exit_code], [false, "run_failed", 3]);
    assert.match(r.detail!, /KeyError/);
    assert.ok(!r.detail!.includes(token), "the credential never leaves the adapter");
  });

  it("says the tool is missing, and that e2e runs are not its own", async () => {
    rmSync(join(root, "schemathesis"), { force: true });
    const missing = await run();
    assert.deepEqual([missing.ok, missing.reason], [false, "tool_not_installed"]);
    const e2e = await callAdapter({ category: "test", impl: "schemathesis", fn: "tera_test_e2e_run", args: [root, join(root, "e2e.json")], repoRoot: root });
    assert.deepEqual([(e2e.parsed as Result).ok, (e2e.parsed as Result).reason], [false, "not_configured"]);
  });
});
