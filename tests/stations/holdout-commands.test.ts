// (FR-INSPECT-01, FR-VERIFY-03, design.md §9.12): a holdout test
// run that ran no test decides nothing, on the change or the base, and never
// reaches the builder; the inspector may run each kind of holdout file with
// its own command, and its prompt names the command each file is run with.
// Real git, the none adapters, scripted agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { ranNoTests, renderInstructions } from "../../cli/src/loop/inspection.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { evidenceOf, scripted, stationProject, writeFiles } from "./helpers.ts";

type Criterion = { ac_id: string; outcome: string; base?: string; reason?: string };
const criteriaOf = (record: Record<string, unknown>) => (record.summary as { criteria: Criterion[] }).criteria;
const ISSUE = { id: "1", identifier: "HC-1", title: "t", description: "", state: "Ready", labels: [], priority: null, blocked_by: [], branch_name: null, url: null, created_at: null, updated_at: null };

describe("a holdout run that ran no test (KT-260)", () => {
  it("is no_tests_ran on the base, never a red, and the builder is not told to fix it: the unit goes on to certification, which refuses the criterion (KT-503, KT-511)", async () => {
    const f = stationProject("## Ready\n- [HC-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n\n## Done\n", {
      maxAttempts: 2,
      // The command for this kind of file collects nothing from it, as a Python runner would from a TypeScript test.
      inspector: "      test_commands:\n        - files: \"holdout/*.test.ts\"\n          run: \"echo 'no tests ran in 0.00s'; exit 5; {file}\"\n",
    });
    try {
      const inspector = scripted([writeFiles({ "holdout/AC-1.test.ts": "expect(read('extra.txt')).toBe('yes')\n" })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" }), writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "not_certified", "a proof that runs no test proves nothing, so the criterion is not certified");
      const [record] = evidenceOf(f.root, "holdout.acceptance");
      assert.equal(record!.outcome, "INCONCLUSIVE", "a run of no test is not a failure of the change, and is not a pass");
      const [run] = readdirSync(join(runtimeDir(f.root), "runs"));
      const base = JSON.parse(readFileSync(join(runtimeDir(f.root), "runs", run!, "holdout", "HC-1", "base.json"), "utf8")) as Criterion[];
      assert.deepEqual(base.map((c) => [c.ac_id, c.outcome, c.reason]), [["AC-1", "INCONCLUSIVE", "no_tests_ran"]], "nor is it a red on the base");
      assert.ok(builder.prompts.every((p) => !p.includes("inspection found unmet")), "the builder is never asked to make an unrun test pass");
    } finally {
      f.cleanup();
    }
  });

  it("is told apart from a test that ran and failed", () => {
    assert.equal(ranNoTests(5, "============ no tests ran in 0.00s ============"), true, "pytest");
    assert.equal(ranNoTests(5, "ERROR: file or directory not found: holdout/AC-1.test.ts\ncollected 0 items"), true, "pytest, nothing collected");
    assert.equal(ranNoTests(1, "No test files found, exiting with code 1"), true, "vitest");
    assert.equal(ranNoTests(1, "No tests found, exiting with code 1"), true, "jest");
    assert.equal(ranNoTests(0, "# tests 0\n# pass 0"), true, "node:test");
    assert.equal(ranNoTests(0, "?   \texample.com/app\t[no test files]"), true, "go test");
    assert.equal(ranNoTests(0, "Finished in 0.001 seconds\n0 examples, 0 failures"), true, "rspec");
    assert.equal(ranNoTests(0, "No tests executed!"), true, "phpunit");
    assert.equal(ranNoTests(0, "Tests run: 0, Failures: 0, Errors: 0, Skipped: 0"), true, "maven");
    assert.equal(ranNoTests(0, "  0 passing (2ms)"), true, "mocha");
    assert.equal(ranNoTests(1, "  0 passing (2ms)\n  1 failing"), false, "mocha, a test that ran and failed");
    assert.equal(ranNoTests(1, "FAILED holdout/AC-1_test.py::test_yes - assert 'no' == 'yes'\n1 failed in 0.02s"), false, "a test that ran and failed");
    assert.equal(ranNoTests(5, "make: *** [check] Error 5"), false, "exit 5 from anything but pytest decides nothing by itself");
    assert.equal(ranNoTests(1, "# tests 10\n# fail 1"), false);
  });
});

describe("holdout runners detected from the base revision (ADR-083, KT-366)", () => {
  it("runs each stack's holdout files with its own runner from its own folder when the policy declares none, and the record names them", async () => {
    const f = stationProject("## Ready\n- [HR-1] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n  AC-2: given a build, when it finishes, then app sees it too (check: holdout.acceptance).\n\n## Done\n", {
      testCommand: null,
      // Two node stacks, the root's and app/'s, each run with node's own runner; nothing in the policy says so.
      files: { "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "app/package.json": JSON.stringify({ scripts: { test: "node --test" } }) },
    });
    try {
      const inspector = scripted([writeFiles({
        "holdout/AC-1.test.mjs": "import { test } from 'node:test'; import assert from 'node:assert'; import { readFileSync } from 'node:fs';\ntest('yes', () => assert.equal(readFileSync('extra.txt', 'utf8'), 'yes\\n'));\n",
        // app/'s own holdout folder, run from app/: the inspector may write there because app/ has a runner of its own.
        "app/holdout/AC-2.test.mjs": "import { test } from 'node:test'; import assert from 'node:assert'; import { readFileSync } from 'node:fs';\ntest('seen', () => assert.equal(readFileSync('../extra.txt', 'utf8'), 'yes\\n'));\n",
      })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      // The holdout runs are node's own test runner, which skips its files when it finds itself inside this test run: it must not.
      const env = { ...process.env };
      delete env["NODE_TEST_CONTEXT"];
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector, env });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const [record] = evidenceOf(f.root, "holdout.acceptance");
      assert.deepEqual(criteriaOf(record!).map((c) => [c.ac_id, c.outcome, c.base]), [["AC-1", "PASS", "FAIL"], ["AC-2", "PASS", "FAIL"]]);
      assert.equal((record!.producer as { command: string }).command, "node --test {file}\nnode --test {file}\ntest ! -e built.txt || grep -qx ok built.txt {file}", "the detected runners, then the test_unit fallback");
      assert.match(inspector.prompts[0]!, /a file matching `app\/holdout\/\*\*\/\*\.\{js,jsx,mjs,cjs,ts,tsx,mts,cts\}`: `node --test \{file\}` run in `app\/` with \{file\} relative to it, so write these under `app\/holdout\/`/, "the inspector is told where each kind of file runs");
      const [run] = readdirSync(join(runtimeDir(f.root), "runs"));
      const manifest = JSON.parse(readFileSync(join(runtimeDir(f.root), "runs", run!, "holdout", "HR-1", "inspection.json"), "utf8")) as { runners: { dir?: string; run: string }[] };
      assert.deepEqual(manifest.runners.map((r) => [r.dir ?? ".", r.run]), [["app", "node --test {file}"], [".", "node --test {file}"]], "the runners the base implied are kept with the inspection, so every attempt runs the same");
    } finally {
      f.cleanup();
    }
  });
});

describe("holdout commands per kind of file (KT-260)", () => {
  it("runs a file with the first test_commands entry its path matches, and any other with test_command", async () => {
    const f = stationProject("## Ready\n- [HC-2] Say yes\n  AC-1: given a build, when it finishes, then extra.txt says yes (check: holdout.acceptance).\n  AC-2: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n", {
      inspector: "      test_commands:\n        - files: \"holdout/*_test.py\"\n          run: \"python3 {file}\"\n",
    });
    try {
      const inspector = scripted([writeFiles({
        // Only python3 runs this; `sh` would fail it on the change as well as the base.
        "holdout/AC-1_test.py": "assert open('extra.txt').read() == 'yes\\n'\n",
        "holdout/AC-2.test.sh": "grep -qx ok built.txt\n",
      })]);
      const builder = scripted([writeFiles({ "built.txt": "ok\n", "extra.txt": "yes\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const [record] = evidenceOf(f.root, "holdout.acceptance");
      assert.deepEqual(criteriaOf(record!).map((c) => [c.ac_id, c.outcome, c.base]), [["AC-1", "PASS", "FAIL"], ["AC-2", "PASS", "FAIL"]]);
      assert.equal((record!.producer as { command: string }).command, "python3 {file}\nsh {file}", "the record names every command a file may be run with");
    } finally {
      f.cleanup();
    }
  });

  it("names in the inspector's prompt the exact command each kind of file is run with", () => {
    const skill = { name: "t", description: "t", body: "{{ test_commands }}", references: [], digest: "sha256:abc" };
    const both = renderInstructions(skill, ISSUE as never, null, [], { byFiles: [{ files: "holdout/**/*.test.ts*", run: "npx --prefix web vitest run {file}" }], fallback: "python -m pytest {file}" });
    assert.match(both, /a file matching `holdout\/\*\*\/\*\.test\.ts\*`: `npx --prefix web vitest run \{file\}`/);
    assert.match(both, /any other file: `python -m pytest \{file\}`/);
    assert.match(renderInstructions(skill, ISSUE as never, null, [], { byFiles: [], fallback: "sh {file}" }), /every file: `sh \{file\}`/);
    assert.match(renderInstructions(skill, ISSUE as never, null), /none configured/, "with no command, the inspector is told a test cannot run");
    // What the repository is and how its tests are written, from AGENTS.md as the base holds it.
    const brief = { ...skill, body: "{{ repository }}" };
    assert.match(renderInstructions(brief, ISSUE as never, null, [], { byFiles: [], fallback: null }, "How its tests are written:\npytest under tests/."), /^<!-- standard work[^\n]*-->\n\nHow its tests are written:\npytest under tests\/\.\n/);
    assert.match(renderInstructions(brief, ISSUE as never, null), /Nothing is recorded of the repository yet: read AGENTS\.md and its existing tests\./);
  });
});
