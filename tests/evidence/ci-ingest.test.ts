// W2-CERT-004, FR-VERIFY-01, design.md §9.2 — CI check runs
// become revision-bound evidence. Real subprocess calls through the adapter
// loader against a fixture git adapter (tests/evidence/fixtures/...), plus
// the shipped `none` adapter for the not-configured path.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { CiIngestError, describeFailedRuns, ingestCheckRuns, mapConclusion, type HostCheckRun, type IngestOptions } from "../../cli/src/evidence/ci-ingest.ts";
import { sha256Digest } from "../../cli/src/runtime/canonical-json.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE, newStore, tempRepo } from "./helpers.ts";

const FIXTURE_ROOT = resolve(import.meta.dirname, "fixtures");

function run(overrides: Partial<HostCheckRun> & { id: number; name: string }): HostCheckRun {
  return {
    head_sha: COMMIT,
    status: "completed",
    conclusion: "success",
    started_at: "2026-09-25T10:00:00Z",
    completed_at: "2026-09-25T10:05:00Z",
    details_url: `https://ci.example/job/${overrides.id}`,
    html_url: `https://git.example/runs/${overrides.id}`,
    app: "github-actions",
    output: { title: null, summary: null, text: null },
    ...overrides,
  };
}

function setup(runs: HostCheckRun[], logs: Record<number, string> = {}, env: Record<string, string> = {}) {
  const repo = tempRepo("tera-ci-ingest-");
  const logDir = join(repo, "fake-logs");
  mkdirSync(logDir);
  for (const [id, text] of Object.entries(logs)) writeFileSync(join(logDir, `${id}.log`), text);
  const runsFile = join(repo, "check-runs.json");
  writeFileSync(runsFile, JSON.stringify(runs));
  for (const [k, v] of Object.entries({ FAKE_CHECK_RUNS_JSON: runsFile, FAKE_LOG_DIR: logDir, ...env })) process.env[k] = v;
  const store = newStore(repo);
  const opts: IngestOptions = {
    repoRoot: repo,
    store,
    gitHost: "checks",
    adapterRoot: FIXTURE_ROOT,
    subject: { commit: COMMIT, tree: TREE, base: BASE, repository: "example/repo" },
    runId: "run-1",
    unitId: "UNIT-1",
    traceId: "trace-1",
    attemptNo: 2,
    policyDigest: POLICY_DIGEST,
    requiredGates: ["build", "test"],
    freshnessTtlS: 86400,
    retryDelayMs: 1,
  };
  const cleanup = () => {
    for (const k of ["FAKE_CHECK_RUNS_JSON", "FAKE_LOG_DIR", ...Object.keys(env)]) delete process.env[k];
    rmSync(repo, { recursive: true, force: true });
  };
  return { repo, store, opts, cleanup };
}

describe("mapConclusion", () => {
  const cases: [string | null, string][] = [
    ["success", "PASS"], ["failure", "FAIL"], ["skipped", "NOT_RUN"], ["action_required", "NOT_RUN"],
    ["neutral", "INCONCLUSIVE"], ["cancelled", "INCONCLUSIVE"], ["timed_out", "INCONCLUSIVE"],
    ["stale", "INCONCLUSIVE"], ["startup_failure", "INCONCLUSIVE"], [null, "INCONCLUSIVE"], ["something_new", "INCONCLUSIVE"],
  ];
  for (const [conclusion, outcome] of cases) {
    it(`${String(conclusion)} → ${outcome}`, () => assert.equal(mapConclusion(conclusion), outcome));
  }

  it("only success can ever be PASS", () => {
    for (const [conclusion] of cases) if (conclusion !== "success") assert.notEqual(mapConclusion(conclusion), "PASS");
  });
});

describe("ingestCheckRuns", () => {
  it("turns a GitHub check run into an evidence record with its conclusion, log URI and log digest", async () => {
    const { store, opts, cleanup } = setup([run({ id: 11, name: "test", conclusion: "failure" })], { 11: "3 tests failed\n" });
    try {
      const result = await ingestCheckRuns(opts);
      assert.equal(result.kind, "ingested");
      if (result.kind !== "ingested") return;
      const [record] = result.records;
      assert.equal(record!.gate_id, "test");
      assert.equal(record!.outcome, "FAIL");
      assert.equal(record!.required, true);
      assert.deepEqual(record!.subject, opts.subject);
      assert.equal(record!.attempt_no, 2);
      assert.equal(record!.trace_id, "trace-1");
      assert.equal(record!.producer.policy_digest, POLICY_DIGEST);
      assert.equal(record!.freshness_ttl_s, 86400);
      assert.equal(record!.started_at, "2026-09-25T10:00:00Z");
      assert.equal(record!.finished_at, "2026-09-25T10:05:00Z");
      assert.equal(record!.summary?.conclusion, "failure");
      const artifact = record!.artifacts![0]!;
      assert.equal(artifact.uri, "https://ci.example/job/11");
      assert.equal(artifact.digest, sha256Digest("3 tests failed\n"));
      assert.equal(readFileSync(store.blobPath(artifact.digest)!, "utf8"), "3 tests failed\n");
      const stored = store.lookupGate(TREE, "test");
      assert.deepEqual(stored.state === "recorded" && stored.valid[0], record);
    } finally {
      cleanup();
    }
  });

  it("falls back to the run's own output when the host serves no log, and to html_url for the URI", async () => {
    const { store, opts, cleanup } = setup([run({
      id: 12, name: "lint", details_url: null, app: "external-ci",
      output: { title: "Lint", summary: "0 problems", text: null },
    })]);
    try {
      const result = await ingestCheckRuns(opts);
      const record = result.kind === "ingested" ? result.records[0]! : assert.fail("not ingested");
      assert.equal(record.required, false);
      assert.equal(record.artifacts![0]!.uri, "https://git.example/runs/12");
      assert.equal(readFileSync(store.blobPath(record.artifacts![0]!.digest)!, "utf8"), "Lint\n\n0 problems");
    } finally {
      cleanup();
    }
  });

  it("redacts secrets from logs before storing them", async () => {
    const secret = "ghp_" + "Z".repeat(36);
    const { store, opts, cleanup } = setup([run({ id: 13, name: "build" })], { 13: `token=${secret}\nok\n` });
    try {
      const result = await ingestCheckRuns(opts);
      const record = result.kind === "ingested" ? result.records[0]! : assert.fail("not ingested");
      const stored = readFileSync(store.blobPath(record.artifacts![0]!.digest)!, "utf8");
      assert.equal(stored.includes(secret), false);
      assert.match(stored, /\[REDACTED\]/);
    } finally {
      cleanup();
    }
  });

  it("skips runs still in progress and runs reported for another revision", async () => {
    const { opts, store, cleanup } = setup([
      run({ id: 21, name: "build", status: "in_progress", conclusion: null, completed_at: null }),
      run({ id: 22, name: "test", head_sha: "f".repeat(40) }),
      run({ id: 23, name: "lint" }),
    ]);
    try {
      const result = await ingestCheckRuns(opts);
      assert.equal(result.kind, "ingested");
      if (result.kind !== "ingested") return;
      assert.deepEqual(result.records.map((r) => r.gate_id), ["lint"]);
      assert.deepEqual(result.skipped, [
        { id: 21, name: "build", reason: "not_completed" },
        { id: 22, name: "test", reason: "other_revision" },
      ]);
      assert.equal(store.lookupGate(TREE, "build").state, "missing");
    } finally {
      cleanup();
    }
  });

  it("records every completed execution of a re-run check, in host order", async () => {
    const { opts, cleanup } = setup([
      run({ id: 32, name: "test", conclusion: "success", completed_at: "2026-09-25T11:00:00Z" }),
      run({ id: 31, name: "test", conclusion: "failure" }),
    ]);
    try {
      const result = await ingestCheckRuns(opts);
      assert.deepEqual(result.kind === "ingested" && result.records.map((r) => r.summary?.check_run_id), [31, 32]);
    } finally {
      cleanup();
    }
  });

  it("binds the host's report: a changed report produces a different input digest", async () => {
    // Sequential: each setup points the fixture adapter's env at its own files.
    const digestFor = async (conclusion: string) => {
      const { opts, cleanup } = setup([run({ id: 41, name: "test", conclusion })]);
      try {
        const result = await ingestCheckRuns(opts);
        return result.kind === "ingested" ? result.records[0]!.inputs[0]!.digest : "";
      } finally {
        cleanup();
      }
    };
    assert.notEqual(await digestFor("success"), await digestFor("failure"));
  });

  it("reports not_configured for the shipped none adapter and writes nothing", async () => {
    const { opts, store, cleanup } = setup([]);
    try {
      const result = await ingestCheckRuns({ ...opts, gitHost: "none", adapterRoot: resolve(import.meta.dirname, "..", "..") });
      assert.deepEqual(result, { kind: "not_configured" });
      assert.deepEqual(store.listForUnit("UNIT-1"), []);
    } finally {
      cleanup();
    }
  });

  it("throws checks_unavailable when listing check runs fails", async () => {
    const { opts, cleanup } = setup([], {}, { FAKE_CHECKS_FAIL: "1" });
    try {
      await assert.rejects(ingestCheckRuns(opts), (e: unknown) =>
        e instanceof CiIngestError && e.failure_mode === "checks_unavailable" && e.adapter === "git/checks" && e.unit_id === "UNIT-1");
    } finally {
      cleanup();
    }
  });

  it("throws checks_unavailable when fetching a log fails, before any record is written", async () => {
    const { opts, store, cleanup } = setup([run({ id: 51, name: "test" })], {}, { FAKE_LOG_FAIL: "1" });
    try {
      await assert.rejects(ingestCheckRuns(opts), (e: unknown) => e instanceof CiIngestError && /check_run_log 51/.test(e.message));
      assert.equal(store.lookupGate(TREE, "test").state, "missing");
    } finally {
      cleanup();
    }
  });

  it("describes what failed for the retry: the end of each failed run's log and its failing tests by name, and only names when the host has nothing (KT-407)", async () => {
    const longLog = `${"setup line\n".repeat(600)}FAIL src/orders.test.ts\n  rejects bad input: expected a refusal\ntoken=sk-abcdefghijklmnopqrstuvwxyz0123\n`;
    const { repo, opts, cleanup } = setup([run({ id: 21, name: "test", conclusion: "failure", details_url: "https://github.com/o/r/actions/runs/99/job/21" }), run({ id: 22, name: "lint", conclusion: "failure" }), run({ id: 23, name: "build" })], { 21: longLog });
    const artifacts = join(repo, "fake-artifacts");
    mkdirSync(join(artifacts, "terafactory-report-test"), { recursive: true });
    writeFileSync(join(artifacts, "terafactory-report-test", "test-results.xml"), '<testsuite name="orders"><testcase classname="orders" name="lists in order"/><testcase classname="orders" name="rejects bad input"><failure message="no"/></testcase></testsuite>');
    process.env["FAKE_ARTIFACT_DIR"] = artifacts;
    try {
      const reports = { test: { artifact: "terafactory-report-test", file: "test-results.xml", format: "junit-xml" as const } };
      const [test, lint, gone] = await describeFailedRuns({ repoRoot: repo, gitHost: opts.gitHost, adapterRoot: opts.adapterRoot!, unitId: opts.unitId, commit: COMMIT, names: ["test", "lint", "gone"], reports });
      assert.deepEqual([test!.name, test!.link, test!.failed_tests], ["test", "https://git.example/runs/21", ["orders › rejects bad input"]]);
      assert.match(test!.log_tail, /^setup line\n[\s\S]*FAIL src\/orders\.test\.ts\n  rejects bad input: expected a refusal\n/, "the tail starts at a line and ends where the log ends");
      assert.ok(test!.log_tail.length <= 4_000, "bounded");
      assert.doesNotMatch(test!.log_tail, /sk-abcdefghij/, "redacted before it reaches a prompt");
      assert.deepEqual([lint!.name, lint!.link, lint!.log_tail, lint!.failed_tests], ["lint", "https://git.example/runs/22", "", []], "no log and no report: the name and link alone");
      assert.deepEqual(gone, { name: "gone", link: null, log_tail: "", failed_tests: [] }, "a check the host has no run for is named with nothing else");
    } finally {
      delete process.env["FAKE_ARTIFACT_DIR"];
      cleanup();
    }
  });

  it("says nothing of the change ran when its runner failed under the job or the host shows nothing for the run, and never for a failure the change made (QA 2026-10-16)", async () => {
    const { repo, opts, cleanup } = setup([run({ id: 41, name: "test", conclusion: "failure" }), run({ id: 42, name: "lint", conclusion: "cancelled" }), run({ id: 43, name: "build", conclusion: "failure" })], {
      41: "Run npm test\n##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped.\n",
      43: "FAIL src/orders.test.ts\n  expected 3 orders, got 2\n",
    });
    try {
      const [test, lint, build] = await describeFailedRuns({ repoRoot: repo, gitHost: opts.gitHost, adapterRoot: opts.adapterRoot!, unitId: opts.unitId, commit: COMMIT, names: ["test", "lint", "build"] });
      assert.match(test!.not_started ?? "", /runner has received a shutdown signal/);
      assert.equal(lint!.not_started, "the host shows no log, step or note for the cancelled run");
      assert.equal(build!.not_started, undefined, "an assertion the change failed is the builder's");
    } finally {
      cleanup();
    }
    const refused = setup([run({ id: 44, name: "test", conclusion: "failure" })], {}, { FAKE_LOG_FAIL: "1" });
    try {
      const [test] = await describeFailedRuns({ repoRoot: refused.repo, gitHost: refused.opts.gitHost, adapterRoot: refused.opts.adapterRoot!, unitId: refused.opts.unitId, commit: COMMIT, names: ["test"] });
      assert.equal(test!.not_started, undefined, "a host that would not serve the log has not said nothing ran");
    } finally {
      refused.cleanup();
    }
  });

  it("tells the retry the failed step's own output when the host can tell it apart, not the job's teardown at the end of its log (KT-483)", async () => {
    const teardown = "Print service container logs: postgres\n  database system is shut down\nStop and remove container: redis\n";
    const { repo, opts, cleanup } = setup([run({ id: 31, name: "python-checks", conclusion: "failure" }), run({ id: 32, name: "build", conclusion: "failure" })], { 31: `make lint\n${teardown}`, 32: `compile error\n${teardown}` });
    writeFileSync(join(repo, "fake-logs", "31.failure"), "##[group]Run make lint\napi/utils/retry_after.py:51:93: UP017 Use `datetime.UTC` alias\nFound 6 errors.\n##[error]Process completed with exit code 2.\n");
    try {
      const [lint, build] = await describeFailedRuns({ repoRoot: repo, gitHost: opts.gitHost, adapterRoot: opts.adapterRoot!, unitId: opts.unitId, commit: COMMIT, names: ["python-checks", "build"] });
      assert.match(lint!.log_tail, /UP017 Use `datetime\.UTC` alias\nFound 6 errors\./, "the step's own errors");
      assert.doesNotMatch(lint!.log_tail, /container|shut down/, "none of the teardown");
      assert.match(build!.log_tail, /compile error\n[\s\S]*Stop and remove container/, "a log whose failed step the host cannot find is read from its end, as before");
    } finally {
      cleanup();
    }
  });

  it("reads a CI gate's per-test report from the artifact its job uploaded, and a missing one as missing (KT-200)", async () => {
    const { repo, store, opts, cleanup } = setup([run({ id: 11, name: "test", details_url: "https://github.com/o/r/actions/runs/99/job/11" }), run({ id: 12, name: "build" })]);
    const artifacts = join(repo, "fake-artifacts");
    mkdirSync(join(artifacts, "terafactory-report-test"), { recursive: true });
    writeFileSync(join(artifacts, "terafactory-report-test", "test-results.xml"), '<testsuite name="orders"><testcase classname="orders" name="lists in order"/><testcase classname="orders" name="rejects bad input"><failure message="no"/></testcase></testsuite>');
    process.env["FAKE_ARTIFACT_DIR"] = artifacts;
    try {
      const reports = { test: { artifact: "terafactory-report-test", file: "test-results.xml", format: "junit-xml" as const } };
      const result = await ingestCheckRuns({ ...opts, reports });
      assert.equal(result.kind, "ingested");
      const [test, build] = result.kind === "ingested" ? result.records : [];
      const tests = test!.summary?.["tests"] as { status: string; results: { name: string; outcome: string }[] };
      assert.equal(tests.status, "parsed");
      assert.deepEqual(tests.results.map((t) => [t.name, t.outcome]), [["lists in order", "PASS"], ["rejects bad input", "FAIL"]]);
      const artifact = test!.artifacts?.find((a) => a.kind === "report");
      assert.match(readFileSync(store.blobPath(artifact!.digest)!, "utf8"), /lists in order/, "the report itself is kept as evidence");
      assert.equal(build!.summary?.["tests"], undefined, "a gate with no report configured carries none");
      rmSync(join(artifacts, "terafactory-report-test"), { recursive: true });
      const missing = await ingestCheckRuns({ ...opts, reports });
      const again = missing.kind === "ingested" ? missing.records[0]! : undefined;
      assert.equal((again!.summary?.["tests"] as { status: string }).status, "missing", "no artifact is never a pass");
    } finally {
      delete process.env["FAKE_ARTIFACT_DIR"];
      cleanup();
    }
  });

  it("asks the host again when a report download fails for a moment, and stops only after it fails each time, in the host's own words, redacted (KT-499)", async () => {
    const { repo, opts, cleanup } = setup([run({ id: 11, name: "test", details_url: "https://github.com/o/r/actions/runs/99/job/11" })]);
    const artifacts = join(repo, "fake-artifacts");
    mkdirSync(join(artifacts, "terafactory-report-test"), { recursive: true });
    writeFileSync(join(artifacts, "terafactory-report-test", "test-results.xml"), '<testsuite name="s"><testcase classname="s" name="works"/></testsuite>');
    const count = join(repo, "artifact-calls");
    Object.assign(process.env, { FAKE_ARTIFACT_DIR: artifacts, FAKE_ARTIFACT_COUNT: count, FAKE_ARTIFACT_FAILS: "1" });
    const reports = { test: { artifact: "terafactory-report-test", file: "test-results.xml", format: "junit-xml" as const } };
    try {
      const once = await ingestCheckRuns({ ...opts, reports });
      const tests = once.kind === "ingested" ? (once.records[0]!.summary?.["tests"] as { status: string }) : undefined;
      assert.deepEqual([tests?.status, readFileSync(count, "utf8").trim()], ["parsed", "2"], "one refusal, then the report on the second ask");
      writeFileSync(count, "0");
      process.env["FAKE_ARTIFACT_FAILS"] = "9";
      await assert.rejects(ingestCheckRuns({ ...opts, reports }), (e: unknown) => {
        assert.ok(e instanceof CiIngestError && e.failure_mode === "checks_unavailable");
        assert.match(e.message, /tera_git_run_artifact terafactory-report-test failed: gh_run_download_failed: error downloading artifact: HTTP 503/);
        assert.doesNotMatch(e.message, /ghs_STUBSTUBSTUBSTUBSTUBSTUBSTUBSTUBSTUB/, "a token in the host's words is redacted");
        return true;
      });
      assert.equal(readFileSync(count, "utf8").trim(), "3", "asked three times before the unit stops");
    } finally {
      for (const k of ["FAKE_ARTIFACT_DIR", "FAKE_ARTIFACT_COUNT", "FAKE_ARTIFACT_FAILS"]) delete process.env[k];
      cleanup();
    }
  });
});
