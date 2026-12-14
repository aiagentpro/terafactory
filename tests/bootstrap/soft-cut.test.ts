// when the repository's own CI was read, the sample only has to show
// that tests run here. Past the soft cut a test step ends as soon as test
// files are seen finishing; until any are, it goes on to the sample limit, so
// a slow start is not taken for a hang. Real commands, real timers, small
// numbers.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { runBootstrap, type LoopDeps } from "../../cli/src/bootstrap/loop.ts";
import { shippedSkillDir } from "../../cli/src/stations/skill.ts";
import { makeProject, repo } from "./helpers.ts";

const SOFT_MS = 600;
const SAMPLE_MS = 8_000;
const file = (n: number): string => `echo '  ✓ src/unit-${n}.test.ts (4 tests) 3ms'`;

const prove = (root: string, probe: Partial<LoopDeps["probe"]>) =>
  runBootstrap({ root, base: "main", budget: { maxIterations: 0, maxWallMs: 60_000 }, skillDir: shippedSkillDir("bootstrap-repair"), survey: "", probe: { stepTimeoutMs: 60_000, testSmokeMs: SAMPLE_MS, ...probe } });

const testStep = (r: Awaited<ReturnType<typeof prove>>) => r.probe.workspaces[0]!.steps.find((s) => s.step === "test")!;

describe("the soft cut ends a sample that is plainly running tests (KT-442)", () => {
  it("ends the test step at the soft cut when files had finished, long before the sample limit", async () => {
    const fx = repo(makeProject(`${file(1)}\n${file(2)}\n${file(3)}\nsleep 30`));
    try {
      const r = await prove(fx.root, { testSoftCutMs: SOFT_MS });
      const step = testStep(r);
      assert.equal(step.class, "unfinished");
      assert.deepEqual(step.progress, { done: 3, unit: "files" });
      assert.ok(step.duration_ms < SAMPLE_MS / 2, `cut at ${step.duration_ms} ms, not at the limit`);
      assert.equal(r.outcome, "green");
    } finally {
      fx.cleanup();
    }
  });

  it("goes on past the soft cut while no file has finished, and ends the moment one does", async () => {
    const fx = repo(makeProject(`sleep 2\n${file(1)}\n${file(2)}\nsleep 30`));
    try {
      const r = await prove(fx.root, { testSoftCutMs: SOFT_MS });
      const step = testStep(r);
      assert.equal(step.class, "unfinished");
      assert.ok((step.progress?.done ?? 0) >= 1);
      assert.ok(step.duration_ms >= 1_800 && step.duration_ms < SAMPLE_MS - 1_000, `cut at ${step.duration_ms} ms: after the first files, before the limit`);
    } finally {
      fx.cleanup();
    }
  });

  it("is still a timeout when nothing finishes by the sample limit: a slow start is given the whole sample, not more", async () => {
    const fx = repo(makeProject("sleep 30"));
    try {
      const r = await prove(fx.root, { testSoftCutMs: SOFT_MS, testSmokeMs: 1_500 });
      assert.equal(testStep(r).class, "timeout");
      assert.notEqual(r.outcome, "green");
    } finally {
      fx.cleanup();
    }
  });

  it("does nothing without a soft cut: the step runs to the sample limit", async () => {
    const fx = repo(makeProject(`${file(1)}\nsleep 30`));
    try {
      const r = await prove(fx.root, { testSmokeMs: 1_500 });
      const step = testStep(r);
      assert.equal(step.class, "unfinished");
      assert.ok(step.duration_ms >= 1_400, `ran to the limit, ${step.duration_ms} ms`);
    } finally {
      fx.cleanup();
    }
  });

  it("a soft cut at or above the sample limit is ignored", async () => {
    const fx = repo(makeProject(`${file(1)}\nsleep 30`));
    try {
      const r = await prove(fx.root, { testSmokeMs: 1_500, testSoftCutMs: 5_000 });
      assert.ok(testStep(r).duration_ms >= 1_400);
    } finally {
      fx.cleanup();
    }
  });
});
