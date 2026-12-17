// per-test results from a test gate's report, and how a criterion
// that names a test is judged from them. Golden inputs for each supported
// format; a command gate that records them; the rules the certifier and
// the QA view share.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadConfigFromText } from "../../cli/src/config/config-loader.ts";
import { runCommandGates } from "../../cli/src/evidence/command-gate.ts";
import { criterionOutcome, MAX_TEST_RESULTS, parseTestReport, TestReportParseError, testReportFrom, type TestReport } from "../../cli/src/evidence/test-results.ts";
import type { TrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";
import { BASE, COMMIT, newStore, POLICY_DIGEST, tempRepo, TREE } from "./helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

// Node's junit reporter, as `npm test` in the reference project writes it.
const NODE_JUNIT = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
\t<testsuite name="item (FR-7)" time="0.01" disabled="0" errors="0" tests="3" failures="1" skipped="1" hostname="h">
\t\t<testcase name="createItem fills defaults" time="0.001" classname="test"/>
\t\t<testcase name="validateItem rejects bad input" time="0.001" classname="test" failure="bad">
\t\t\t<failure type="testCodeFailure" message="bad">AssertionError</failure>
\t\t</testcase>
\t\t<testcase name="due dates &amp; &quot;time zones&quot;" time="0" classname="test"><skipped type="skipped" message="later"/></testcase>
\t</testsuite>
\t<testcase name="top level" time="0.001" classname="test"/>
</testsuites>`;

const JEST_JSON = JSON.stringify({ testResults: [{ assertionResults: [
  { title: "enqueues", ancestorTitles: ["queue"], status: "passed" },
  { title: "acks", ancestorTitles: ["queue"], status: "failed" },
  { title: "later", ancestorTitles: [], status: "pending" },
] }] });

const NODE_TAP = `TAP version 13
# Subtest: queue
    # Subtest: enqueues
    ok 1 - enqueues
    # Subtest: acks
    not ok 2 - acks
    ok 3 - later # SKIP not yet
    1..3
ok 1 - queue
1..1`;

function record(outcome: EvidenceRecord["outcome"], tests?: TestReport): EvidenceRecord {
  return { outcome, summary: tests ? { tests } : {} } as unknown as EvidenceRecord;
}

describe("test reports (KT-158)", () => {
  it("reads Node's JUnit: names, suites, failures, skips and XML entities", () => {
    assert.deepEqual(parseTestReport("junit-xml", NODE_JUNIT), [
      { name: "createItem fills defaults", suite: "item (FR-7)", outcome: "PASS" },
      { name: "validateItem rejects bad input", suite: "item (FR-7)", outcome: "FAIL" },
      { name: 'due dates & "time zones"', suite: "item (FR-7)", outcome: "NOT_RUN" },
      { name: "top level", outcome: "PASS" },
    ]);
  });

  it("reads Jest/Vitest JSON and TAP, including Node's nested subtests and SKIP", () => {
    assert.deepEqual(parseTestReport("json-test-reporter", JEST_JSON), [
      { name: "enqueues", suite: "queue", outcome: "PASS" },
      { name: "acks", suite: "queue", outcome: "FAIL" },
      { name: "later", outcome: "NOT_RUN" },
    ]);
    assert.deepEqual(parseTestReport("tap", NODE_TAP).map((r) => [r.name, r.outcome]), [["enqueues", "PASS"], ["acks", "FAIL"], ["later", "NOT_RUN"], ["queue", "PASS"]]);
  });

  it("reads go test -v output: every test and subtest, a failure and a skip", () => {
    const out = ["=== RUN   TestSI", "--- PASS: TestSI (0.00s)", "=== RUN   TestOrdinal", "=== RUN   TestOrdinal/neg", "    --- FAIL: TestOrdinal/neg (0.00s)", "--- FAIL: TestOrdinal (0.00s)", "--- SKIP: TestLater (0.00s)", "FAIL", "FAIL\texample.com/m\t0.2s", ""].join("\n");
    assert.deepEqual(parseTestReport("go-test", out), [
      { name: "TestSI", outcome: "PASS" }, { name: "TestOrdinal/neg", outcome: "FAIL" }, { name: "TestOrdinal", outcome: "FAIL" }, { name: "TestLater", outcome: "NOT_RUN" },
    ]);
    assert.throws(() => parseTestReport("go-test", "nothing here"), TestReportParseError);
  });

  it("refuses what is not a report of its format, and records why", () => {
    assert.throws(() => parseTestReport("junit-xml", "all good"), TestReportParseError);
    assert.throws(() => parseTestReport("json-test-reporter", "{"), TestReportParseError);
    assert.throws(() => parseTestReport("tap", "nothing here"), TestReportParseError);
    assert.deepEqual(testReportFrom("junit-xml", null), { format: "junit-xml", status: "missing", detail: "the check wrote no report at its report path" });
    assert.equal(testReportFrom("junit-xml", "<html/>").status, "unparseable");
    const big = `<testsuites>${Array.from({ length: MAX_TEST_RESULTS + 5 }, (_, i) => `<testcase name="t${i}"/>`).join("")}</testsuites>`;
    const bounded = testReportFrom("junit-xml", big);
    assert.ok(bounded.status === "parsed" && bounded.results.length === MAX_TEST_RESULTS && bounded.truncated === true);
  });

  it("judges a criterion by the test it names, never by the suite passing", () => {
    const tests = testReportFrom("junit-xml", NODE_JUNIT);
    const green = record("PASS", tests);
    assert.deepEqual(criterionOutcome(green, "createItem fills defaults"), { outcome: "PASS", basis: "test" });
    assert.deepEqual(criterionOutcome(green, "item (FR-7) > createItem fills defaults"), { outcome: "PASS", basis: "test" }, "suite > name also matches");
    assert.deepEqual(criterionOutcome(green, "createItem fills defaults and more"), { outcome: "FAIL", basis: "test", detail: "test_not_found" });
    assert.deepEqual(criterionOutcome(green, "validateItem rejects bad input"), { outcome: "FAIL", basis: "test" });
    assert.deepEqual(criterionOutcome(green, 'due dates & "time zones"'), { outcome: "NOT_RUN", basis: "test", detail: "test_not_run" });
    assert.deepEqual(criterionOutcome(record("PASS", testReportFrom("junit-xml", null)), "x"), { outcome: "INCONCLUSIVE", basis: "test", detail: "report_missing" });
    assert.deepEqual(criterionOutcome(record("PASS", testReportFrom("junit-xml", "<html/>")), "x"), { outcome: "INCONCLUSIVE", basis: "test", detail: "report_unparseable" });
    assert.deepEqual(criterionOutcome(record("FAIL"), "x"), { outcome: "FAIL", basis: "gate" }, "no per-test results and a failing suite: the criterion fails with it");
    // a passing suite with no per-test results cannot vouch for a named test.
    assert.deepEqual(criterionOutcome(record("PASS"), "multiplies"), { outcome: "INCONCLUSIVE", basis: "test", detail: "no_test_report" });
    assert.deepEqual(criterionOutcome(record("PASS"), undefined), { outcome: "PASS", basis: "gate" }, "a criterion naming only its check is judged by it");
    assert.deepEqual(criterionOutcome(green, undefined), { outcome: "PASS", basis: "gate" }, "no named test: the gate decides");
    assert.deepEqual(criterionOutcome(undefined, "x"), { outcome: "NOT_RUN", basis: "gate" });
  });
});

async function policy(commands: Record<string, string>, format: string): Promise<TrustedPolicy> {
  const lines = Object.entries(commands).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`).join("\n");
  const text = `project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n  commands:\n${lines}\n    test_output_format: ${format}\n    test_output_path: out/results.xml\ncertify:\n  required_gates: [command.test_unit, command.lint]\n`;
  return { ref: "refs/heads/main:agentic.config.yaml", commit: COMMIT, digest: POLICY_DIGEST, config: await loadConfigFromText(text, REPO_ROOT) };
}

describe("a test gate records its per-test results (KT-158)", () => {
  it("stores the report as an artifact and the parsed results in the record; a stale report never counts", async () => {
    const repo = tempRepo("tera-test-results-");
    try {
      const store = newStore(repo);
      writeFileSync(join(repo, "junit.xml"), NODE_JUNIT);
      const p = await policy({ test_unit: "mkdir -p out && cp junit.xml out/results.xml", lint: "true" }, "junit-xml");
      const [unit, lint] = await runCommandGates({ store, policy: p, worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 1, timeoutMs: 10_000 });
      const tests = unit!.summary?.["tests"] as TestReport;
      assert.equal(tests.status, "parsed");
      assert.equal(tests.status === "parsed" && tests.results.length, 4);
      const artifact = unit!.artifacts?.find((a) => a.kind === "report");
      assert.equal(readFileSync(store.blobPath(artifact!.digest)!, "utf8"), NODE_JUNIT);
      assert.equal(lint!.summary?.["tests"], undefined, "only test commands are read for a report");

      // The next run's command writes nothing: the report from before is removed, not read.
      const again = await runCommandGates({ store, policy: await policy({ test_unit: "true", lint: "true" }, "junit-xml"), worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 2, timeoutMs: 10_000 });
      assert.equal((again[0]!.summary?.["tests"] as TestReport).status, "missing");

      const none = await runCommandGates({ store, policy: await policy({ test_unit: "true", lint: "true" }, "none"), worktree: repo, subject: { commit: COMMIT, tree: TREE, base: BASE }, runId: "r", unitId: "U", attemptNo: 3, timeoutMs: 10_000 });
      assert.equal(none[0]!.summary?.["tests"], undefined, "test_output_format: none keeps gate-level results");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
