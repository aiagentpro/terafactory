// BOOT.8: the environment's state in words that match the run. A table over
// every outcome, written and not written, and the states before and between
// runs; never "not proven yet" after a run.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import type { BootstrapBaseline } from "../../cli/src/bootstrap/baseline.ts";
import type { BootstrapLive, LiveFinished } from "../../cli/src/bootstrap/stream.ts";
import { readiness, type ReadinessInput } from "../../cli/src/bootstrap/words.ts";

const live = (over: Partial<BootstrapLive> = {}): BootstrapLive => ({
  trace_id: "t", started_at: "2026-10-10T12:00:00Z", last_at: "2026-10-10T12:03:00Z", base_revision: "abc", execution: "container", repair: true, max_iterations: 6, max_wall_minutes: 45,
  discovered: null, iteration: 1, phase: "done", lanes: [], probes: [], repairs: [], converged: null, unconverged: null, finished: null, ...over,
});
const finished = (over: Partial<LiveFinished>): LiveFinished => ({ state: "finished", duration_ms: 180_000, write: false, raised: [], findings_open: 0, ...over });
const input = (over: Partial<ReadinessInput>): ReadinessInput => ({ run: { state: "idle" }, live: null, recipe: { present: false, digest: null }, baseline: null, baseline_current: null, base: "main", ...over });
const baseline = (over: Partial<BootstrapBaseline> = {}): BootstrapBaseline => ({
  schema_version: 1, outcome: "green", base_revision: "abc", recipe_digest: "sha256:r", captured_at: "2026-10-10T12:03:00Z", execution: "container",
  workspaces: [{ dir: ".", stack: "typescript", steps: [], tests: { total: 412, failed: 0 } }], tests_ran: true, failing_tests: [], flaky_tests: [], ...over,
});

describe("the readiness sentence (BOOT.8)", () => {
  it("before any run: not proven yet, saying files were read but nothing ran", () => {
    const r = readiness(input({}));
    assert.equal(r.tone, "none");
    assert.match(r.detail!, /has not run/);
  });

  it("while running: what it is doing now", () => {
    assert.match(readiness(input({ run: { state: "running" }, live: live({ phase: "repairing", finished: null }) })).headline, /repairing the recipe/);
    assert.match(readiness(input({ run: { state: "running" }, live: live({ phase: "probing", finished: null }) })).headline, /install, build and tests/);
  });

  it("green, recorded and in force: proven, with the count of tests", () => {
    const r = readiness(input({
      live: live({ converged: { outcome: "green", recipe_digest: "sha256:r" }, finished: finished({ outcome: "green", baseline: { tests_ran: true, total: 412, failing: 0, flaky: 0 } }) }),
      recipe: { present: true, digest: "sha256:r" },
    }));
    assert.equal(r.tone, "proven");
    assert.match(r.headline, /its 412 tests pass on main/);
  });

  it("green but not written: proven by this run, and the recipe is not recorded yet", () => {
    const r = readiness(input({ live: live({ converged: { outcome: "green", recipe_digest: "sha256:r" }, finished: finished({ outcome: "green", baseline: { tests_ran: true, total: 12, failing: 0, flaky: 0 } }) }) }));
    assert.equal(r.tone, "pending");
    assert.match(r.headline, /^Proven: .*not recorded yet/);
    assert.doesNotMatch(r.headline, /Not proven/);
  });

  it("green and written on the policy branch, not merged: waiting for review", () => {
    const r = readiness(input({ live: live({ converged: { outcome: "green", recipe_digest: "sha256:r" }, finished: finished({ outcome: "green", write: true, persisted: { committed: true, holdout_runners: [] }, baseline: { tests_ran: true, total: 12, failing: 0, flaky: 0 } }) }) }));
    assert.equal(r.tone, "pending");
    assert.match(r.headline, /waiting for review/);
  });

  it("green with a baseline: names the tests that already fail and why that is fine", () => {
    const r = readiness(input({
      live: live({ converged: { outcome: "green_with_baseline", recipe_digest: "sha256:r" }, finished: finished({ outcome: "green_with_baseline", baseline: { tests_ran: true, total: 300, failing: 3, flaky: 1 } }) }),
      recipe: { present: true, digest: "sha256:r" },
    }));
    assert.equal(r.tone, "proven");
    assert.match(r.detail!, /3 tests already fail on main/);
    assert.match(r.detail!, /1 test gave different answers/);
  });

  it("green with no tests: it builds, but nothing can show a change keeps behavior", () => {
    const r = readiness(input({ live: live({ converged: { outcome: "green", recipe_digest: "sha256:r" }, finished: finished({ outcome: "green", baseline: { tests_ran: false, total: 0, failing: 0, flaky: 0 } }) }), recipe: { present: true, digest: "sha256:r" } }));
    assert.match(r.headline, /no test ran/);
  });

  it("needs input: one named ask per blocker (FR-BOOT-06)", () => {
    const blockers = [{ name: "NPM_TOKEN", why: "the install reads a private registry" }, { name: "LICENSE_KEY", why: "the build checks a license" }];
    const r = readiness(input({ live: live({ unconverged: { outcome: "needs_input", reasons: [], blockers }, finished: finished({ outcome: "needs_input" }) }) }));
    assert.equal(r.tone, "blocked");
    assert.match(r.headline, /2 things only you can provide/);
    assert.deepEqual(r.asks, blockers);
  });

  it("unconverged: why it stopped and how many repairs it made, never 'not run'", () => {
    const r = readiness(input({ live: live({
      repairs: [{ iteration: 1, stage: "repair", source: "agent", ops: ["set node 20"], addressing: [], status: "applied" }, { iteration: 2, stage: "repair", source: "agent", ops: [], addressing: [], status: "refused" }],
      unconverged: { outcome: "unconverged", failure_mode: "bootstrap.no_progress", detail: "the same failure twice after a change to the recipe", reasons: [], blockers: [] },
      finished: finished({ outcome: "unconverged" }),
    }) }));
    assert.equal(r.tone, "partial");
    assert.match(r.detail!, /stopped because the same failure twice/);
    assert.match(r.detail!, /1 repair on the way/);
  });

  it("a run that failed to start: says so with its reason", () => {
    const r = readiness(input({ run: { state: "failed" }, live: live({ finished: finished({ state: "failed", detail: "no sandbox is configured" }) }) }));
    assert.equal(r.tone, "blocked");
    assert.equal(r.detail, "no sandbox is configured");
  });

  it("a recipe in force with no baseline here, or a stale one: prove it again", () => {
    assert.match(readiness(input({ recipe: { present: true, digest: "sha256:r" } })).headline, /no proof of it/);
    assert.match(readiness(input({ recipe: { present: true, digest: "sha256:r" }, baseline: baseline(), baseline_current: false })).headline, /changed since the last proof/);
    assert.equal(readiness(input({ recipe: { present: true, digest: "sha256:r" }, baseline: baseline(), baseline_current: true })).tone, "proven");
  });
});

describe("a sampled proof reads as proven in part (KT-439)", () => {
  it("says the tests ran as a sample and that the CI's run is the whole suite, never a count of tests passing", () => {
    const r = readiness(input({
      live: live({ converged: { outcome: "green", recipe_digest: "sha256:r" }, finished: finished({ outcome: "green", baseline: { tests_ran: true, total: 0, failing: 0, flaky: 0, partial: true } }) }),
      recipe: { present: true, digest: "sha256:r" },
    }));
    assert.equal(r.tone, "proven");
    assert.match(r.headline, /Proven in part: it installs, builds and starts its tests on main/);
    assert.match(r.detail!, /sample/);
    assert.match(r.detail!, /CI's full run/);
    assert.doesNotMatch(r.headline, /tests pass/);
  });

  it("the kept baseline reads the same way", () => {
    const r = readiness(input({ recipe: { present: true, digest: "sha256:r" }, baseline: baseline({ tests_partial: true, workspaces: [{ dir: ".", stack: "typescript", steps: [] }] }), baseline_current: true }));
    assert.match(r.headline, /Proven in part/);
  });
});
