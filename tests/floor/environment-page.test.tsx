// BOOT.7, BOOT.9, BOOT.11 on the floor: the environment page says where the
// commands run before anything runs, shows each station and repair as the log
// says, ends on a proof, and on the hosted platform says why nothing can run
// in place of the button.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import type { BootstrapLive } from "../../cli/src/bootstrap/stream.ts";
import { readiness } from "../../cli/src/bootstrap/words.ts";
import type { BootstrapView } from "../../cli/src/services/bootstrap-control.ts";
import { EnvironmentPage, startsByItself } from "../../floor-client/src/components/EnvironmentPage.tsx";

const live = (over: Partial<BootstrapLive> = {}): BootstrapLive => ({
  trace_id: "t", started_at: "2026-10-10T12:00:00Z", last_at: "2026-10-10T12:01:00Z", base_revision: "0123456789abcdef", execution: "container", repair: true, max_iterations: 6, max_wall_minutes: 45,
  discovered: { workspaces: [{ dir: ".", stack: "typescript", install: "npm ci", test: "npm test", holdout: false }, { dir: "services/api", stack: "python", install: "pip install -e .", test: "pytest", holdout: false }], toolchains: [{ name: "node", version: "20.11.1", source: ".nvmrc" }], services: [{ name: "db", image: "postgres:16" }], system_packages: [], env: [{ name: "DATABASE_URL", kind: "derived_from_service" }], uncovered: [] },
  iteration: 1, phase: "probing",
  lanes: [
    { dir: ".", stack: "typescript", steps: [{ step: "install", state: "pass", duration_ms: 12_300 }, { step: "test", state: "running", run: "npm test", started_at: "2026-10-10T12:00:50Z" }], checks: [] },
    { dir: "services/api", stack: "python", steps: [{ step: "install", state: "environment", duration_ms: 400, signature: "pg_config executable not found", tail: "Error: pg_config executable not found." }, { step: "test", state: "skipped" }], checks: [] },
  ],
  probes: [{ iteration: 0, outcome: "unconverged", reasons: ["install in services/api could not run"] }],
  repairs: [{ iteration: 1, stage: "repair", source: "known_tool", ops: ["add system package libpq-dev"], addressing: [{ workspace: "services/api", step: "install", class: "environment", signature: "pg_config executable not found" }], status: "applied" }],
  converged: null, unconverged: null, finished: null, ...over,
});

const view = (over: Partial<BootstrapView> = {}): BootstrapView => {
  const v: Omit<BootstrapView, "readiness"> = {
    recipe: { present: false, digest: null, derived_by: null, system_packages: [], workspaces: [] }, baseline: null, baseline_current: null, findings: [],
    policy: { mode: "ask", auto_raise_min_severity: "medium", max_stories_per_run: 10, repair: true }, tracker: "none",
    run: { state: "idle" }, live: null, where: { execution: "host", can_start: true }, base: "main", uploads: [], ...over,
  };
  return { ...v, readiness: over.readiness ?? readiness({ run: v.run, live: v.live, recipe: v.recipe, baseline: v.baseline, baseline_current: v.baseline_current, base: v.base }) };
};

describe("the environment page (BOOT.7)", () => {
  it("offers no source upload: the Environment page is every project's, and source arrives with the project (KT-670)", () => {
    const html = renderToString(<EnvironmentPage initial={view()} />);
    assert.doesNotMatch(html, /Upload source|Upload more source|type="file"[^>]*id="source-file"/);
  });

  it("before a run on this machine, says so before the button (AC3)", () => {
    const html = renderToString(<EnvironmentPage initial={view()} />);
    assert.match(html, /Not proven yet/);
    const where = html.search(/runs the project(&#39;|')s commands on this machine/);
    const button = html.indexOf("Prove it and record the recipe");
    assert.ok(where !== -1 && button !== -1 && where < button, "where it runs is said before the button");
  });

  it("while running: what it read, a lane per workspace with a running station, and why a step stopped", () => {
    const html = renderToString(<EnvironmentPage initial={view({ run: { state: "running" }, live: live() })} />);
    assert.match(html, /What it read/);
    assert.match(html, /node 20\.11\.1, as <code>\.nvmrc<\/code> says/);
    assert.match(html, /db <code>postgres:16<\/code>/);
    assert.match(html, /station station--running/);
    assert.match(html, /station station--pass/);
    assert.match(html, /Install stopped: pg_config executable not found/);
    assert.match(html, /Proving…/, "the start button says a run is going");
    assert.match(html, /disabled/);
  });

  it("a repair card names what it saw and what it changed (AC2)", () => {
    const html = renderToString(<EnvironmentPage initial={view({ run: { state: "running" }, live: live() })} />);
    assert.match(html, /Round 1/);
    assert.match(html, /a known fix/);
    assert.match(html, /Saw<\/span>Install in services\/api: pg_config executable not found/);
    assert.match(html, /Changed<\/span><code>add system package libpq-dev<\/code>/);
    assert.match(html, /Running the project again with it/);
  });

  it("at the end, a proof with its numbers", () => {
    const done = live({
      phase: "done", converged: { outcome: "green_with_baseline", recipe_digest: "sha256:0123456789abcdef0123" },
      repairs: [{ ...live().repairs[0]!, result: "green_with_baseline" }],
      finished: { state: "finished", outcome: "green_with_baseline", duration_ms: 194_000, write: true, persisted: { committed: true, holdout_runners: [] }, raised: [], findings_open: 0, baseline: { tests_ran: true, total: 412, failing: 3, flaky: 1 } },
    });
    const html = renderToString(<EnvironmentPage initial={view({ run: { state: "finished", outcome: "green_with_baseline" }, live: done })} />);
    assert.match(html, /<dd>409<\/dd>/);
    assert.match(html, /fail on main already/);
    assert.match(html, /<dd>3m14s<\/dd>/);
    assert.match(html, /waiting for review/);
    assert.match(html, /Then everything ran/);
  });

  it("on the hosted platform, says why nothing runs here in place of the buttons (BOOT.11)", () => {
    const html = renderToString(<EnvironmentPage initial={view({ where: { execution: null, can_start: false, why_not: "Not needed here: on the hosted platform each ticket runs in a fresh sandbox of its own." } })} />);
    assert.match(html, /Not needed here: on the hosted platform each ticket runs in a fresh sandbox/);
    assert.doesNotMatch(html, /Prove it and record/);
  });

  it("a run that needs input lists each ask by name", () => {
    const blocked = live({ phase: "done", unconverged: { outcome: "needs_input", reasons: [], blockers: [{ name: "NPM_TOKEN", why: "the install reads a private registry" }] }, finished: { state: "finished", outcome: "needs_input", duration_ms: 60_000, write: false, raised: [], findings_open: 0 } });
    const html = renderToString(<EnvironmentPage initial={view({ run: { state: "finished", outcome: "needs_input" }, live: blocked })} />);
    assert.match(html, /<code>NPM_TOKEN<\/code> the install reads a private registry/);
  });
});

describe("on the hosted platform (BOOT.12)", () => {
  it("says it runs on terafactory's workers in the organization's sandbox, on its model key, and that it waits for a worker", () => {
    const html = renderToString(<EnvironmentPage initial={view({ where: { execution: "container", can_start: true, worker: true }, run: { state: "queued" } })} />);
    assert.match(html, /your organization(&#39;|')s sandbox/);
    assert.match(html, /your organization(&#39;|')s agent on its own model key/);
    assert.match(html, /waiting for a worker to start it/);
    assert.match(html, /Waiting for a worker…/);
  });
  it("the proof says what the repairs cost on the organization's key", () => {
    const done = live({ phase: "done", converged: { outcome: "green", recipe_digest: "sha256:0123456789abcdef0123" }, finished: { state: "finished", outcome: "green", duration_ms: 90_000, write: true, raised: [], findings_open: 0, baseline: { tests_ran: true, total: 12, failing: 0, flaky: 0 }, cost_usd: 0.4213 } });
    const html = renderToString(<EnvironmentPage initial={view({ where: { execution: "container", can_start: true, worker: true }, run: { state: "finished", outcome: "green" }, live: done })} />);
    assert.match(html, /<dd>\$0\.42<\/dd>/);
    assert.match(html, /on your organization(&#39;|')s model key/);
  });
});

describe("setup hands over to the first proof (BOOT.9)", () => {
  const container = view({ where: { execution: "container", can_start: true } });
  it("starts by itself in a container when nothing has run, once", () => {
    assert.equal(startsByItself(container, true, false), true);
    assert.equal(startsByItself(container, true, true), false, "never a second time");
  });
  it("never by itself outside setup, on this machine, or after a run", () => {
    assert.equal(startsByItself(container, false, false), false);
    assert.equal(startsByItself(view(), true, false), false, "on this machine it waits for a click");
    assert.equal(startsByItself(view({ where: { execution: "container", can_start: true }, live: live() }), true, false), false);
    assert.equal(startsByItself(view({ where: { execution: null, can_start: false, why_not: "x" } }), true, false), false);
  });
});

describe("a proof that does not hold the person, and shows real progress (KT-439)", () => {
  it("tells a person they need not wait, with the way on, while it runs", () => {
    const html = renderToString(<EnvironmentPage settingUp initial={view({ run: { state: "running" }, live: live() })} />);
    assert.match(html, /You do not have to wait here/);
    assert.match(html, /<a[^>]*href="\/"[^>]*>Start the line on the board<\/a>/);
  });

  it("shows how many test files have finished, and the sample limit, not the wall-clock ceiling", () => {
    const l = live({ test_smoke_minutes: 5, lanes: [{ dir: ".", stack: "typescript", steps: [{ step: "install", state: "pass", duration_ms: 27_000 }, { step: "test", state: "running", run: "npm test", started_at: "2026-10-10T12:00:50Z", progress: { done: 42, unit: "files" } }], checks: [] }] });
    const html = renderToString(<EnvironmentPage initial={view({ run: { state: "running" }, live: l })} />);
    assert.match(html, /42 test files done/);
    assert.match(html, /tests are sampled for up to 5 min/);
    assert.doesNotMatch(html, /of up to 45 min/);
  });

  it("shows a service with no tests by its build, proven after the recipe, as that service's stations (KT-759)", () => {
    const l = live({ phase: "build_check", lanes: [
      { dir: ".", stack: "typescript", steps: [{ step: "install", state: "pass", duration_ms: 27_000 }, { step: "test", state: "pass", duration_ms: 9_000 }], checks: [] },
      { dir: "services/ads", stack: "unknown", steps: [], checks: [{ step: "install", state: "pass", duration_ms: 1_000, purpose: "build_check" }, { step: "build", state: "running", run: "sh ./gradlew --no-daemon -q classes", started_at: "2026-10-10T12:00:50Z", purpose: "build_check" }] },
    ] });
    const html = renderToString(<EnvironmentPage initial={view({ run: { state: "running" }, live: l })} />);
    assert.match(html, /services\/ads/);
    assert.match(html, /building the services that have no tests/);
    const lane = html.slice(html.indexOf("services/ads"));
    assert.match(lane, /Build/, "its build is a station of its lane");
  });

  it("a sampled step is shown as ran, with how far it got, and says the whole suite is the CI's", () => {
    const l = live({ lanes: [{ dir: ".", stack: "typescript", steps: [{ step: "install", state: "pass", duration_ms: 27_000 }, { step: "test", state: "unfinished", duration_ms: 300_000, progress: { done: 118, unit: "files" } }], checks: [] }] });
    const html = renderToString(<EnvironmentPage initial={view({ live: l })} />);
    assert.match(html, /ran as a sample, 118 test files done/);
    assert.match(html, /station station--pass/);
    assert.match(html, /whole suite is your CI/);
  });
});

describe("what the repository's CI showed is on the proof (KT-441)", () => {
  it("shows how many of the CI's checks pass on the default branch beside the sample", () => {
    const l = live({ finished: { state: "finished", outcome: "green", duration_ms: 330_000, write: false, raised: [], findings_open: 2, baseline: { tests_ran: true, total: 0, failing: 0, flaky: 0, partial: true }, ci: { state: "read", commit: "abcdef0123", passing: 6, failing: 2, failing_names: ["e2e", "perf"] } }, converged: { outcome: "green", recipe_digest: "sha256:" + "a".repeat(64) } });
    const html = renderToString(<EnvironmentPage initial={view({ live: l, base: "main" })} />);
    assert.match(html, /6\/8/);
    assert.match(html, /of your CI(&#39;|')s checks pass on main/);
  });
});
