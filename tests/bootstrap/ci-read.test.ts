// the proof samples the tests, so what the whole suite did is read
// from the repository's own CI on its default branch: which checks pass,
// which fail (a defect of the repository, a finding to raise as a story), or
// why that could not be read. Never a reason for the proof to stop.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";

import { AdapterError } from "../../cli/src/adapters/loader.ts";
import { readDefaultBranchCi } from "../../cli/src/bootstrap/ci-read.ts";
import { failureExcerpt } from "../../cli/src/evidence/log-excerpt.ts";
import { findingsFrom, readFindings } from "../../cli/src/bootstrap/findings.ts";
import { runBootstrap } from "../../cli/src/bootstrap/loop.ts";
import { bootstrapProject } from "../../cli/src/bootstrap/run.ts";
import { readBootstrapLog } from "../../cli/src/bootstrap/stream.ts";
import { ciWords, readiness } from "../../cli/src/bootstrap/words.ts";
import type { HostCheckRun } from "../../cli/src/evidence/ci-ingest.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const TF = resolve(import.meta.dirname, "../..");
const CONFIG = "project:\n  name: demo\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const who = { id: "cli:test", roles: ["engineering_lead"] as const };
const TRACE = "0192a000-0000-7000-8000-000000000041";

const run = (name: string, conclusion: string | null, over: Partial<HostCheckRun> = {}): HostCheckRun => ({
  id: 1, name, head_sha: "x", status: conclusion === null ? "in_progress" : "completed", conclusion, started_at: null, completed_at: null,
  details_url: null, html_url: `https://github.example/runs/${name}`, app: "github-actions", output: { title: null, summary: null, text: null }, ...over,
});

describe("what the repository's CI showed on its default branch (KT-441)", () => {
  it("counts passing checks and names failing ones with their words and link, leaving out terafactory's own", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const got = await readDefaultBranchCi({
        root: fx.root, gitHost: "github", base: "main",
        runs: async () => [
          run("unit", "success"), run("lint", "success"), run("skipped-job", "skipped"),
          run("e2e", "failure", { output: { title: "3 tests failed", summary: "checkout > pays by card", text: null } }),
          run("integration", "timed_out"),
          run("terafactory/certify", "failure"),
          run("still-running", null),
        ],
      });
      assert.equal(got.state, "read");
      if (got.state !== "read") return;
      assert.equal(got.passing, 3);
      assert.deepEqual(got.failing.map((f) => f.name), ["e2e", "integration"]);
      assert.equal(got.failing[0]!.summary, "3 tests failed: checkout > pays by card");
      assert.equal(got.failing[0]!.url, "https://github.example/runs/e2e");
      assert.match(got.commit, /^[0-9a-f]{40}$/);
    } finally {
      fx.cleanup();
    }
  });

  it("reads each check's newest run only, as the host's status does: re-runs on the commit are one check (KT-730)", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const got = await readDefaultBranchCi({
        root: fx.root, gitHost: "github", base: "main",
        // On QA a workflow re-ran deployment-tests on the head after every merge: thirteen failed runs, one check.
        runs: async () => [
          ...[3, 9, 5].map((id) => run("deployment-tests", "failure", { id, html_url: `https://github.example/runs/${id}` })),
          run("flaky", "failure", { id: 2 }), run("flaky", "success", { id: 7 }),
          run("unit", "success", { id: 4 }),
        ],
      });
      assert.equal(got.state, "read");
      if (got.state !== "read") return;
      assert.deepEqual(got.failing.map((f) => [f.name, f.url]), [["deployment-tests", "https://github.example/runs/9"]], "one finding per failing check, with its newest run's link");
      assert.equal(got.passing, 2, "a check whose newest run passed is passing, each counted once");
    } finally {
      fx.cleanup();
    }
  });

  it("reads the statuses CI outside the host's checks reports, a check run of the same name keeping its place, and asks no job log of one (KT-745)", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const logs: number[] = [];
      const got = await readDefaultBranchCi({
        root: fx.root, gitHost: "github", base: "main",
        runs: async () => [run("build", "success", { id: 11 })],
        statuses: async () => [
          { context: "continuous-integration/jenkins/branch", state: "failure", description: "This commit cannot be built", target_url: "https://ci.example.test/job/7" },
          { context: "ci/azure-devops", state: "error", description: null, target_url: null },
          { context: "ci/circleci", state: "success", description: "Your tests passed", target_url: null },
          { context: "ci/slow", state: "pending", description: null, target_url: null },
          { context: "build", state: "failure", description: "an older reporter of the same check", target_url: null },
          { context: "terafactory/certify", state: "failure", description: null, target_url: null },
        ],
        logOf: async (id) => (logs.push(id), null),
      });
      assert.equal(got.state, "read");
      if (got.state !== "read") return;
      assert.equal(got.passing, 2, "the check run named build, and circleci's status");
      assert.deepEqual(got.failing.map((f) => [f.name, f.conclusion, f.url, f.summary]), [
        ["continuous-integration/jenkins/branch", "failure", "https://ci.example.test/job/7", "This commit cannot be built"],
        ["ci/azure-devops", "error", null, ""],
      ]);
      assert.deepEqual(logs, [], "a status has no job log on the host");
      const onlyStatuses = await readDefaultBranchCi({ root: fx.root, gitHost: "github", base: "main", runs: async () => null, statuses: async () => [{ context: "Jenkins", state: "success", description: null, target_url: null }] });
      assert.deepEqual(onlyStatuses.state === "read" && [onlyStatuses.passing, onlyStatuses.failing.length], [1, 0], "a repository whose CI reports only statuses has its CI read");
      const none = await readDefaultBranchCi({ root: fx.root, gitHost: "github", base: "main", runs: async () => [], statuses: async () => null });
      assert.equal(none.state === "unavailable" && none.reason.startsWith("the host holds no completed CI check run or status for "), true);
    } finally {
      fx.cleanup();
    }
  });

  it("says why when it cannot be read, and never throws for a host that failed", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      assert.deepEqual(await readDefaultBranchCi({ root: fx.root, gitHost: "none", base: "main" }), { state: "unavailable", reason: "no git host is connected, so there is no CI to read" });
      const none = await readDefaultBranchCi({ root: fx.root, gitHost: "github", base: "main", runs: async () => null });
      assert.equal(none.state === "unavailable" && /holds no completed CI check run/.test(none.reason), true);
      const own = await readDefaultBranchCi({ root: fx.root, gitHost: "github", base: "main", runs: async () => [run("terafactory/certify", "success")] });
      assert.equal(own.state, "unavailable", "only terafactory's own check is not a CI");
      const down = await readDefaultBranchCi({ root: fx.root, gitHost: "github", base: "main", runs: async () => { throw new AdapterError("gh: HTTP 502 ghp_" + "a".repeat(36), "git", "github", "tera_git_commit_check_runs"); } });
      assert.equal(down.state, "unavailable");
      assert.doesNotMatch(down.state === "unavailable" ? down.reason : "", /ghp_/, "a token is redacted");
      const missing = await readDefaultBranchCi({ root: fx.root, gitHost: "github", base: "no-such-branch", runs: async () => [] });
      assert.match(missing.state === "unavailable" ? missing.reason : "", /no commit here/);
    } finally {
      fx.cleanup();
    }
  });
});

describe("a failing CI check is a finding to raise as a story (KT-441)", () => {
  it("one red-base finding per failing check, high, with its words, link and commit, and not for a passing CI", async () => {
    const fx = repo(makeProject("echo '3 passed in 0.1s'"));
    try {
      const r = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 } });
      const ctx = { configChecks: ["test_unit"], detectedHoldout: new Set<string>(), now: new Date("2026-10-11T12:00:00Z") };
      const red = findingsFrom(r, { ...ctx, ci: { state: "read", commit: "a".repeat(40), passing: 4, failing: [{ name: "e2e", conclusion: "failure", url: "https://github.example/runs/9", summary: "3 tests failed", log_excerpt: [] }] } });
      const f = red.find((x) => x.kind === "red_base" && x.title.startsWith("e2e"));
      assert.ok(f);
      assert.equal(f.severity, "high");
      assert.equal(f.fix.type, "repo_change");
      assert.equal(f.fix.auto_applicable, false);
      assert.ok(f.evidence.some((e) => e.includes("3 tests failed")) && f.evidence.some((e) => e.includes("a".repeat(40))));
      assert.match(f.detail, /not in the environment/);
      const green = findingsFrom(r, { ...ctx, ci: { state: "read", commit: "a".repeat(40), passing: 5, failing: [] } });
      assert.equal(green.some((x) => x.title.includes("fails in your CI")), false);
      const unread = findingsFrom(r, { ...ctx, ci: { state: "unavailable", reason: "no CI" } });
      assert.equal(unread.some((x) => x.title.includes("fails in your CI")), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe("a stack no sandbox carries yet is named at setup (KT-762)", () => {
  it("lists each such stack with its folders, as the machine's to leave unrun, and nothing when there is none", async () => {
    const fx = repo(makeProject("echo '3 passed in 0.1s'"));
    try {
      const r = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 } });
      const ctx = { configChecks: ["test_unit"], detectedHoldout: new Set<string>(), now: new Date("2026-11-05T12:00:00Z") };
      const found = findingsFrom(r, { ...ctx, unsupported: [{ stack: "Scala", dirs: [".", "services/pricing"] }] }).filter((f) => f.kind === "stack_unsupported");
      assert.deepEqual(found.map((f) => [f.title, f.severity, f.fix.type]), [["terafactory cannot build or test Scala here yet", "medium", "external_input"]]);
      assert.match(found[0]!.detail, /found in the repository's root, services\/pricing/);
      assert.match(found[0]!.detail, /never as a fault of its change/);
      assert.equal(findingsFrom(r, ctx).some((f) => f.kind === "stack_unsupported"), false);
    } finally {
      fx.cleanup();
    }
  });
});

describe("the proof carries what the CI showed (KT-441)", () => {
  const prove = (fx: { root: string }, ciRead: () => Promise<Parameters<typeof findingsFrom>[1]["ci"] & object>, trace = TRACE) =>
    bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: false, who, trace, ciRead });

  it("records the CI on the finished event and the failing checks as findings, and the proof is green all the same", async () => {
    const fx = repo({ ...makeProject("echo '3 passed in 0.1s'"), "agentic.config.yaml": CONFIG });
    try {
      const out = await prove(fx, async () => ({ state: "read", commit: "b".repeat(40), passing: 7, failing: [{ name: "e2e", conclusion: "failure", url: null, summary: "", log_excerpt: [] }, { name: "perf", conclusion: "cancelled", url: null, summary: "", log_excerpt: [] }] }));
      assert.equal(out.result.outcome, "green");
      const finished = readBootstrapLog(fx.root, TRACE).at(-1)!.payload as { ci: Record<string, unknown> };
      assert.deepEqual(finished.ci, { state: "read", commit: "b".repeat(40), passing: 7, failing: 2, failing_names: ["e2e", "perf"] });
      const titles = readFindings(fx.root).findings.map((f) => f.title);
      assert.ok(titles.includes("e2e fails in your CI on the default branch") && titles.includes("perf fails in your CI on the default branch"));
    } finally {
      fx.cleanup();
    }
  });

  it("an unreadable CI is told as such and changes nothing else", async () => {
    const fx = repo({ ...makeProject("echo '3 passed in 0.1s'"), "agentic.config.yaml": CONFIG });
    try {
      const out = await prove(fx, async () => ({ state: "unavailable", reason: "the host holds no completed CI check run for abc1234" }));
      assert.equal(out.result.outcome, "green");
      assert.deepEqual((readBootstrapLog(fx.root, TRACE).at(-1)!.payload as { ci: unknown }).ci, { state: "unavailable", reason: "the host holds no completed CI check run for abc1234" });
    } finally {
      fx.cleanup();
    }
  });

  it("is read before the proof runs, and also for a proof that did not converge: the CI's result stands on its own", async () => {
    const fx = repo({ ...makeProject("echo 'sh: 1: nothing: not found' >&2; exit 127"), "agentic.config.yaml": CONFIG });
    try {
      let asked = 0;
      const out = await prove(fx, async () => { asked += 1; return { state: "read", commit: "c".repeat(40), passing: 3, failing: [{ name: "e2e", conclusion: "failure", url: null, summary: "", log_excerpt: [] }] }; });
      assert.equal(asked, 1);
      assert.notEqual(out.result.outcome, "green");
      const log = readBootstrapLog(fx.root, TRACE);
      assert.equal(log.findIndex((e) => e.type === "bootstrap.started") >= 0, true);
      assert.deepEqual((log.at(-1)!.payload as { ci: { failing: number } }).ci.failing, 1);
      assert.ok(readFindings(fx.root).findings.some((f) => f.title === "e2e fails in your CI on the default branch"));
    } finally {
      fx.cleanup();
    }
  });

  it("a CI that was read gives the sample its soft cut; one that was not leaves it to the sample limit (KT-442)", async () => {
    const read = repo({ ...makeProject("echo '3 passed in 0.1s'"), "agentic.config.yaml": CONFIG });
    const unread = repo({ ...makeProject("echo '3 passed in 0.1s'"), "agentic.config.yaml": CONFIG });
    try {
      await prove(read, async () => ({ state: "read", commit: "d".repeat(40), passing: 5, failing: [] }));
      const started = readBootstrapLog(read.root, TRACE).find((e) => e.type === "bootstrap.started")!.payload as Record<string, unknown>;
      assert.deepEqual([started["test_smoke_minutes"], started["test_soft_cut_minutes"]], [5, 2]);
      await prove(unread, async () => ({ state: "unavailable", reason: "no CI" }));
      const without = readBootstrapLog(unread.root, TRACE).find((e) => e.type === "bootstrap.started")!.payload as Record<string, unknown>;
      assert.deepEqual([without["test_smoke_minutes"], without["test_soft_cut_minutes"]], [5, 0]);
    } finally {
      read.cleanup();
      unread.cleanup();
    }
  });
});

describe("what the CI showed is said beside the proof (KT-441)", () => {
  it("a green CI says the whole suite passes there; a failing one names the checks", () => {
    assert.equal(ciWords({ state: "read", commit: "abcdef0123", passing: 6, failing: 0 }, "main"), "Your CI is green on main at abcdef0: the whole suite passes there (6 checks).");
    assert.match(ciWords({ state: "read", commit: "abcdef0123", passing: 4, failing: 2, failing_names: ["e2e", "perf"] }, "main")!, /2 checks of your CI fail on main at abcdef0: e2e, perf\./);
    assert.equal(ciWords({ state: "unavailable", reason: "none" }, "main"), null);
    assert.equal(ciWords(undefined, "main"), null);
  });

  it("joins the readiness sentence of a proof that was sampled", () => {
    const r = readiness({
      run: { state: "finished", outcome: "green" },
      live: {
        trace_id: "t", started_at: "2026-10-11T12:00:00Z", last_at: "2026-10-11T12:05:00Z", base_revision: "abc", execution: "container", repair: true, max_iterations: 6, max_wall_minutes: 45,
        discovered: null, iteration: 0, phase: "done", lanes: [], probes: [], repairs: [], converged: { outcome: "green", recipe_digest: "sha256:r" }, unconverged: null,
        finished: { state: "finished", outcome: "green", duration_ms: 330_000, write: false, raised: [], findings_open: 0, baseline: { tests_ran: true, total: 0, failing: 0, flaky: 0, partial: true }, ci: { state: "read", commit: "abcdef0123", passing: 6, failing: 0 } },
      },
      recipe: { present: true, digest: "sha256:r" }, baseline: null, baseline_current: null, base: "main",
    });
    assert.match(r.headline, /Proven in part/);
    assert.match(r.detail!, /Your CI is green on main at abcdef0/);
  });
});

describe("a failing check carries the lines of its log that name the failure (KT-445)", () => {
  const LOG = [
    "2026-10-11T10:00:01.0000000Z Running 212 tests using 2 workers",
    "2026-10-11T10:00:09.0000000Z \u001b[31m  1) [chromium] › e2e/checkout.spec.ts:12:5 › pays by card ──────\u001b[39m",
    "2026-10-11T10:00:09.1000000Z     Error: expect(received).toBeVisible() — Timeout 5000ms exceeded",
    "2026-10-11T10:00:10.0000000Z   2) [chromium] › e2e/login.spec.ts:8:3 › signs in",
    "2026-10-11T10:00:10.0000000Z installing something unrelated",
    "2026-10-11T10:05:00.0000000Z   2 failed",
    "2026-10-11T10:05:00.0000000Z   210 passed (5m)",
    "2026-10-11T10:05:01.0000000Z ##[error]Process completed with exit code 1.",
    "2026-10-11T10:05:01.0000000Z   1) [chromium] › e2e/checkout.spec.ts:12:5 › pays by card ──────",
  ].join("\n");

  it("takes the lines that name a failing test, its error and the runner's counts, once each, with no time stamps or colour", () => {
    const lines = failureExcerpt(LOG);
    assert.ok(lines.some((l) => l.includes("checkout.spec.ts:12:5 › pays by card")));
    assert.ok(lines.some((l) => l.includes("signs in")));
    assert.ok(lines.includes("    Error: expect(received).toBeVisible() — Timeout 5000ms exceeded"));
    assert.ok(lines.includes("  2 failed") && lines.includes("  210 passed (5m)"));
    assert.ok(lines.includes("##[error]Process completed with exit code 1."));
    assert.equal(lines.filter((l) => l.includes("pays by card")).length, 1, "a line seen twice is kept once");
    assert.equal(lines.some((l) => l.includes("installing something unrelated") || /^\d{4}-/.test(l) || l.includes("\u001b")), false);
  });

  it("keeps the last lines when none names a failure, redacts a token, and bounds what it keeps", () => {
    const quiet = Array.from({ length: 40 }, (_, i) => `step ${i}`).join("\n");
    assert.deepEqual(failureExcerpt(quiet).slice(-1), ["step 39"]);
    assert.equal(failureExcerpt(quiet).length, 15);
    assert.doesNotMatch(failureExcerpt(`FAIL token ghp_${"a".repeat(36)} leaked`).join("\n"), /ghp_/);
    const noisy = Array.from({ length: 200 }, (_, i) => `FAIL test number ${i}`).join("\n");
    assert.equal(failureExcerpt(noisy).length, 30);
  });

  it("is on the failing check, and on the story's evidence beside its words and link; a log the host does not serve changes nothing", async () => {
    const fx = repo(makeProject("echo ok"));
    try {
      const got = await readDefaultBranchCi({
        root: fx.root, gitHost: "github", base: "main",
        runs: async () => [run("unit", "success"), run("e2e", "failure", { id: 77 }), run("perf", "failure", { id: 78 })],
        logOf: async (id) => (id === 77 ? LOG : null),
      });
      assert.equal(got.state, "read");
      if (got.state !== "read") return;
      assert.ok(got.failing.find((f) => f.name === "e2e")!.log_excerpt.some((l) => l.includes("pays by card")));
      assert.deepEqual(got.failing.find((f) => f.name === "perf")!.log_excerpt, []);
      const r = await runBootstrap({ root: fx.root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 30_000 } });
      const f = findingsFrom(r, { configChecks: ["test_unit"], detectedHoldout: new Set<string>(), now: new Date("2026-10-11T12:00:00Z"), ci: got }).find((x) => x.title.startsWith("e2e fails"))!;
      assert.ok(f.evidence.some((l) => l.includes("2 failed")) && f.evidence.some((l) => l.includes("pays by card")));
    } finally {
      fx.cleanup();
    }
  });
});
