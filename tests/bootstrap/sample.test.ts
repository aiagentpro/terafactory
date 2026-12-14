// the environment proof samples a test suite instead of running all
// of it. A test step cut at the sample limit while tests were running is
// `unfinished`: the environment works, and the whole suite is the CI's. A
// step that printed nothing, or whose output shows the machine at fault, is
// still the timeout it always was. Real commands in real worktrees.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { classifyStep, failureSignature, testProgress } from "../../cli/src/bootstrap/classify.ts";
import { runBootstrap, type LoopDeps } from "../../cli/src/bootstrap/loop.ts";
import { probeRecipe } from "../../cli/src/bootstrap/probe.ts";
import { parseRecipe } from "../../cli/src/bootstrap/recipe.ts";
import type { BootstrapEvent } from "../../cli/src/bootstrap/types.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const SAMPLE_MS = 1_500;
const files = (n: number): string => Array.from({ length: n }, (_, i) => `echo '  ✓ src/unit-${i}.test.ts (4 tests) 3ms'`).join("\n");

function run(fx: { root: string }, over: Partial<LoopDeps["probe"]> = {}, more: Partial<LoopDeps> = {}) {
  const events: { event: BootstrapEvent; detail: Record<string, unknown> }[] = [];
  const result = runBootstrap({
    root: fx.root, base: "main", budget: { maxIterations: 2, maxWallMs: 5 * 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "- Root: make",
    probe: { stepTimeoutMs: 30_000, testSmokeMs: SAMPLE_MS, ...over },
    emit: (event, detail) => events.push({ event, detail }),
    ...more,
  });
  return { result, events };
}

describe("a sampled test step is told apart from a broken one (KT-439)", () => {
  it("counts the test files a runner printed as done, in whatever runner's words", () => {
    assert.deepEqual(testProgress("  ✓ src/a.test.ts (3 tests) 4ms\n  ✓ src/b.spec.tsx (1 test) 2ms\n"), { done: 2, unit: "files" });
    assert.deepEqual(testProgress("PASS src/a.test.js\nFAIL src/b.test.js\nPASS src/c.test.js"), { done: 3, unit: "files" });
    assert.deepEqual(testProgress("ok  \tgithub.com/x/a\t0.12s\nok  \tgithub.com/x/b\t0.4s"), { done: 2, unit: "packages" });
    assert.deepEqual(testProgress("tests/a.py ....  [ 12%]\ntests/b.py ..  [ 47%]"), { done: 47, unit: "percent" });
    assert.equal(testProgress("installing\nbuilding\n"), null);
  });

  it("a sampled test step cut off while tests were running is unfinished; anything else cut off is a timeout", () => {
    const cut = (output: string, sampled = true) => classifyStep({ step: "test", exit_code: null, timed_out: true, output, sampled });
    assert.equal(cut("✓ src/a.test.ts (3 tests) 4ms\n✓ src/b.test.ts (2 tests) 3ms"), "unfinished");
    assert.equal(cut("✓ src/a.test.ts (3 tests) 4ms", false), "timeout", "cut at the step's own limit, not the sample's");
    assert.equal(cut(""), "timeout", "nothing was printed: a hang, not a sample");
    assert.equal(cut("✓ src/a.test.ts (3 tests)\nsh: 1: jq: not found"), "timeout", "the machine is at fault");
    assert.equal(cut("✓ src/a.test.ts (3 tests)\nError: connect ECONNREFUSED 127.0.0.1:5432"), "timeout");
    assert.equal(classifyStep({ step: "install", exit_code: null, timed_out: true, output: "✓ src/a.test.ts", sampled: true }), "timeout", "only tests are sampled");
  });

  it("a signature has no terminal colour codes in it", () => {
    assert.equal(failureSignature("\u001b[31mError: network failure\u001b[39m\n"), "Error: network failure");
  });
});

describe("a project whose tests run past the sample limit is proven in part (KT-439)", () => {
  it("is green with a partial baseline, says how far it got, and is not run a second time", async () => {
    const fx = repo(makeProject(`${files(7)}\nsleep 30`));
    try {
      const { result, events } = run(fx);
      const r = await result;
      assert.equal(r.outcome, "green");
      assert.equal(r.first_pass, true);
      const test = r.probe.workspaces[0]!.steps.find((s) => s.step === "test")!;
      assert.equal(test.class, "unfinished");
      assert.deepEqual(test.progress, { done: 7, unit: "files" });
      assert.match(test.signature!, /tests did not finish within the 1-minute sample; 7 files had finished/);
      assert.equal(r.baseline!.tests_partial, true);
      assert.equal(r.baseline!.tests_ran, true);
      assert.deepEqual(r.baseline!.flaky_tests, []);
      assert.equal(events.filter((e) => e.event === "bootstrap.step_started" && e.detail["purpose"] === "flaky_check").length, 0, "a sample is not run twice");
      const finished = events.find((e) => e.event === "bootstrap.step_finished" && e.detail["step"] === "test")!;
      assert.equal(finished.detail["class"], "unfinished");
      assert.deepEqual(finished.detail["progress"], { done: 7, unit: "files" });
      assert.equal(events.find((e) => e.event === "bootstrap.started")!.detail["test_smoke_minutes"], 0, "rounds to whole minutes");
    } finally {
      fx.cleanup();
    }
  });

  it("is not proven when the tests printed nothing before the limit: that is a hang", async () => {
    const fx = repo(makeProject("sleep 30"));
    try {
      const r = await run(fx).result;
      assert.notEqual(r.outcome, "green");
      assert.equal(r.probe.workspaces[0]!.steps.find((s) => s.step === "test")!.class, "timeout");
    } finally {
      fx.cleanup();
    }
  });

  it("runs the tests to the step limit when no sample limit is set", async () => {
    const fx = repo(makeProject(`${files(2)}\necho '2 passed in 0.1s'`));
    try {
      const r = await run(fx, { testSmokeMs: 0 }).result;
      assert.equal(r.outcome, "green");
      assert.equal(r.baseline!.tests_partial, undefined);
      assert.equal(r.probe.workspaces[0]!.steps.find((s) => s.step === "test")!.class, "pass");
    } finally {
      fx.cleanup();
    }
  });

  it("a limit the recipe names for its test step is a person's own, and cutting it is not a sample", async () => {
    const fx = repo(makeProject(`${files(2)}\nsleep 30`));
    try {
      const parsed = parseRecipe({
        schema_version: 1, workspaces: [{ dir: ".", stack: "other", install: { run: "true" }, test: { run: "make test", timeout_s: 2 } }], toolchains: [], services: [], env: {}, system_packages: [],
      });
      assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join());
      // The sample limit is far above the recipe's own 2 s: the step is cut at the recipe's, and that is a timeout, not a sample.
      const r = await run(fx, { testSmokeMs: 10 * 60_000, stepTimeoutMs: 20 * 60_000 }, { start: parsed.recipe }).result;
      const test = r.probe.workspaces[0]!.steps.find((s) => s.step === "test")!;
      assert.equal(test.class, "timeout");
      assert.doesNotMatch(test.signature ?? "", /sample/);
    } finally {
      fx.cleanup();
    }
  });
});

describe("a running test step tells how far it has got (KT-439)", () => {
  it("is told at most every few seconds, and only when the count moved", async () => {
    const fx = repo(makeProject("true"));
    try {
      const parsed = parseRecipe({ schema_version: 1, workspaces: [{ dir: ".", stack: "other", test: { run: "make test" } }], toolchains: [], services: [], env: {}, system_packages: [] });
      assert.ok(parsed.ok);
      let t = 0;
      const told: { done: number; unit: string; elapsed_ms: number }[] = [];
      const exec = async (_c: string, _d: string, _l: number, _e: NodeJS.ProcessEnv, onOutput?: (chunk: string) => void) => {
        for (const [at, chunk] of [[1_000, "✓ a.test.ts (1 test) 1ms\n"], [6_000, "✓ b.test.ts (1 test) 1ms\n"], [7_000, "✓ c.test.ts (1 test) 1ms\n"], [13_000, ""]] as const) {
          t = at;
          onOutput?.(chunk);
        }
        return { exitCode: 0, timedOut: false, output: "3 passed" };
      };
      await probeRecipe(parsed.recipe, fx.root, {
        exec, stepTimeoutMs: 60_000, now: () => t, baseEnv: {},
        onStep: (e) => { if (e.phase === "progress") told.push({ done: e.progress.done, unit: e.progress.unit, elapsed_ms: e.elapsed_ms }); },
      });
      assert.deepEqual(told, [{ done: 2, unit: "files", elapsed_ms: 6_000 }, { done: 3, unit: "files", elapsed_ms: 13_000 }]);
    } finally {
      fx.cleanup();
    }
  });
});
