// BOOT.6: every bootstrap is a recorded event stream. A real bootstrap of a
// fixture repository writes a log of its own whose every event validates and
// whose chain verifies, steps are told in order, secrets never reach it, and
// the projection a person sees is folded from it deterministically.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";

import { loadConfig } from "../../cli/src/config/config-loader.ts";
import { bootstrapProject } from "../../cli/src/bootstrap/run.ts";
import { appendBootstrapEvent, bootstrapLogPath, latestBootstrapTrace, projectBootstrap, readBootstrapLog } from "../../cli/src/bootstrap/stream.ts";
import { verifyEventChain } from "../../cli/src/audit/event-chain.ts";
import { InvalidEventError } from "../../cli/src/loop/event-log.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import { makeProject, repo, tree } from "./helpers.ts";

const TF = resolve(import.meta.dirname, "../..");
const CONFIG = "project:\n  name: demo\n  languages: [other]\n  default_base: main\n  tracker: none\n  git_host: none\n";
const who = { id: "cli:test", roles: ["engineering_lead"] as const };
const TRACE = "0192a000-0000-7000-8000-000000000001";
const TOKEN = `ghp_${"Q".repeat(36)}`;

describe("a bootstrap is recorded as it happens (BOOT.6)", () => {
  it("writes a log of its own whose every event validates and whose chain verifies, ending with finished", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: false, who, trace: TRACE });
      assert.equal(latestBootstrapTrace(fx.root), TRACE);
      const v = verifyEventChain(bootstrapLogPath(fx.root, TRACE));
      assert.ok(v.ok, JSON.stringify(v.breaks));
      const types = readBootstrapLog(fx.root, TRACE).map((e) => e.type);
      assert.equal(types[0], "bootstrap.host_execution");
      assert.ok(types.includes("bootstrap.started") && types.includes("bootstrap.discovered"));
      assert.equal(types.at(-1), "bootstrap.finished");
      const finished = readBootstrapLog(fx.root, TRACE).at(-1)!.payload as Record<string, unknown>;
      assert.equal(finished["state"], "finished");
      assert.equal(finished["outcome"], "green");
      assert.deepEqual(finished["baseline"], { tests_ran: true, total: 0, failing: 0, flaky: 0 });
    } finally {
      fx.cleanup();
    }
  });

  it("counts what the repair sessions cost, on the result and on the finished event (BOOT.12)", async () => {
    const fx = repo({ ...makeProject('[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL is not set" >&2; exit 1; }\necho "4 passed"'), "agentic.config.yaml": CONFIG });
    try {
      const ask = async () => ({ ok: true as const, answer: "```yaml\npatch:\n  - op: set_env\n    name: DATABASE_URL\n    spec: { kind: dummy }\n```", usd: 0.0375 });
      const r = await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: true, ask, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: false, who, trace: TRACE });
      assert.equal(r.result.outcome, "green");
      assert.equal(r.cost_usd, 0.0375);
      assert.equal((readBootstrapLog(fx.root, TRACE).at(-1)!.payload as { cost_usd: number }).cost_usd, 0.0375);
    } finally {
      fx.cleanup();
    }
  });

  it("tells each step's start and end before the next step starts", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      await bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: false, who, trace: TRACE });
      const steps = readBootstrapLog(fx.root, TRACE).filter((e) => e.type === "bootstrap.step_started" || e.type === "bootstrap.step_finished");
      assert.ok(steps.length >= 2);
      let open: string | null = null;
      for (const e of steps) {
        const p = e.payload as { workspace: string; step: string; purpose: string };
        const key = `${p.purpose}:${p.workspace}:${p.step}`;
        if (e.type === "bootstrap.step_started") {
          assert.equal(open, null, `${key} started while ${open} was still running`);
          open = key;
        } else if (open !== null) {
          assert.equal(open, key);
          open = null;
        }
      }
      assert.equal(open, null);
    } finally {
      fx.cleanup();
    }
  });

  it("ends with a failed finished event when the bootstrap cannot start, and rethrows", async () => {
    const fx = repo({ ...makeProject("echo '3 passed'"), "agentic.config.yaml": CONFIG });
    try {
      await assert.rejects(() => bootstrapProject({ terafactoryRoot: TF, root: fx.root, repair: false, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: true, who, trace: TRACE }), /sandbox/);
      const last = readBootstrapLog(fx.root, TRACE).at(-1)!;
      assert.equal(last.type, "bootstrap.finished");
      assert.equal((last.payload as { state: string }).state, "failed");
      assert.equal((last.payload as { failure_mode: string }).failure_mode, "bootstrap.sandbox_unavailable");
    } finally {
      fx.cleanup();
    }
  });

  it("stores a secret in a step's output redacted (negative)", () => {
    const fx = tree({});
    try {
      appendBootstrapEvent(fx.root, TRACE, "bootstrap.step_finished", { iteration: 0, purpose: "probe", workspace: ".", step: "install", class: "environment", exit_code: 1, duration_ms: 5, signature: "auth failed", tail: `npm ERR! token ${TOKEN} rejected` });
      const raw = JSON.stringify(readBootstrapLog(fx.root, TRACE));
      assert.ok(!raw.includes(TOKEN), "the token is not stored");
    } finally {
      fx.cleanup();
    }
  });

  it("refuses an event its schema does not allow, writing nothing", () => {
    const fx = tree({});
    try {
      assert.throws(() => appendBootstrapEvent(fx.root, TRACE, "bootstrap.step_finished", { iteration: 0, purpose: "probe", workspace: ".", step: "deploy", class: "pass", exit_code: 0, duration_ms: 1, signature: null }), InvalidEventError);
      assert.deepEqual(readBootstrapLog(fx.root, TRACE), []);
    } finally {
      fx.cleanup();
    }
  });
});

const ev = (type: string, payload: Record<string, unknown>, i: number): EventEnvelope => ({
  schema_version: 1, event_id: `E${String(i).padStart(4, "0")}`, ts: new Date(Date.UTC(2026, 9, 10, 12, 0, i)).toISOString(), trace_id: TRACE, run_id: TRACE, unit_id: null,
  actor: { kind: "system", id: "bootstrap" }, type, payload, prev_hash: null, content_hash: null,
});

describe("the projection a person sees (BOOT.6, BOOT.7)", () => {
  const discovered = { workspaces: [{ dir: ".", stack: "typescript", install: "npm ci", test: "npm test", holdout: false }], toolchains: [{ name: "node", version: "20.11.1", source: ".nvmrc" }], services: [], system_packages: [], env: [{ name: "DATABASE_URL", kind: "dummy" }], uncovered: [] };
  const log = [
    ev("bootstrap.started", { base_revision: "abc", workspaces: 1, derived_by: "seed", execution: "container", repair: true, max_iterations: 6, max_wall_minutes: 45 }, 0),
    ev("bootstrap.discovered", discovered, 1),
    ev("bootstrap.step_started", { iteration: 0, purpose: "probe", workspace: ".", step: "install", run: "npm ci" }, 2),
    ev("bootstrap.step_finished", { iteration: 0, purpose: "probe", workspace: ".", step: "install", class: "pass", exit_code: 0, duration_ms: 900, signature: null }, 3),
    ev("bootstrap.step_started", { iteration: 0, purpose: "probe", workspace: ".", step: "test", run: "npm test" }, 4),
    ev("bootstrap.step_finished", { iteration: 0, purpose: "probe", workspace: ".", step: "test", class: "environment", exit_code: 1, duration_ms: 300, signature: "DATABASE_URL is not set", tail: "Error: DATABASE_URL is not set" }, 5),
    ev("bootstrap.probe_result", { iteration: 0, outcome: "unconverged", reasons: ["test in . could not run"] }, 6),
    ev("bootstrap.repair_proposed", { iteration: 1, source: "agent", ops: ["set env DATABASE_URL (dummy)"], addressing: [{ workspace: ".", step: "test", class: "environment", signature: "DATABASE_URL is not set" }] }, 7),
    ev("bootstrap.repair_applied", { iteration: 1, stage: "repair", source: "agent", ops: ["set env DATABASE_URL (dummy)"] }, 8),
    ev("bootstrap.step_started", { iteration: 1, purpose: "probe", workspace: ".", step: "install", run: "npm ci" }, 9),
  ];

  it("starts every lane from what was read, and shows the running step", () => {
    const live = projectBootstrap(log.slice(0, 3))!;
    assert.equal(live.execution, "container");
    assert.equal(live.discovered!.toolchains[0]!.source, ".nvmrc");
    assert.deepEqual(live.lanes[0]!.steps.map((s) => [s.step, s.state]), [["install", "running"], ["test", "pending"]]);
    assert.equal(live.phase, "probing");
    assert.equal(live.finished, null);
  });

  it("a new round sets every step of the lane back to pending, and the repair carries what it addressed", () => {
    const live = projectBootstrap(log)!;
    assert.equal(live.iteration, 1);
    assert.deepEqual(live.lanes[0]!.steps.map((s) => [s.step, s.state]), [["install", "running"], ["test", "pending"]]);
    assert.equal(live.repairs.length, 1);
    assert.equal(live.repairs[0]!.status, "applied");
    assert.equal(live.repairs[0]!.addressing[0]!.signature, "DATABASE_URL is not set");
    assert.equal(live.repairs[0]!.result, undefined, "no probe has answered it yet");
  });

  it("links a repair to the probe after it, and ends on finished", () => {
    const more = [
      ...log,
      ev("bootstrap.step_finished", { iteration: 1, purpose: "probe", workspace: ".", step: "install", class: "pass", exit_code: 0, duration_ms: 800, signature: null }, 10),
      ev("bootstrap.step_started", { iteration: 1, purpose: "probe", workspace: ".", step: "test", run: "npm test" }, 11),
      ev("bootstrap.step_finished", { iteration: 1, purpose: "probe", workspace: ".", step: "test", class: "pass", exit_code: 0, duration_ms: 400, signature: null, tests: { total: 42, failed: 0 } }, 12),
      ev("bootstrap.probe_result", { iteration: 1, outcome: "green", reasons: [] }, 13),
      ev("bootstrap.step_started", { iteration: 1, purpose: "flaky_check", workspace: ".", step: "test", run: "npm test" }, 14),
      ev("bootstrap.step_finished", { iteration: 1, purpose: "flaky_check", workspace: ".", step: "test", class: "pass", exit_code: 0, duration_ms: 390, signature: null, tests: { total: 42, failed: 0 } }, 15),
      ev("bootstrap.converged", { outcome: "green", iterations: 1, recipe_digest: "sha256:abc" }, 16),
      ev("bootstrap.finished", { state: "finished", outcome: "green", duration_ms: 17_000, write: false, raised: [], findings_open: 1, baseline: { tests_ran: true, total: 42, failing: 0, flaky: 0 } }, 17),
    ];
    const live = projectBootstrap(more)!;
    assert.equal(live.repairs[0]!.result, "green");
    assert.deepEqual(live.lanes[0]!.steps.map((s) => s.state), ["pass", "pass"]);
    assert.equal(live.lanes[0]!.steps[1]!.tests!.total, 42);
    assert.equal(live.lanes[0]!.steps[1]!.run, "npm test", "the command stays once the step ends");
    assert.deepEqual(live.lanes[0]!.checks.map((c) => [c.purpose, c.state]), [["flaky_check", "pass"]]);
    assert.equal(live.phase, "done");
    assert.equal(live.converged!.recipe_digest, "sha256:abc");
    assert.equal(live.finished!.baseline!.total, 42);
    assert.deepEqual(projectBootstrap(more), live, "the same log projects the same view");
  });

  it("a log with no events projects nothing", () => {
    assert.equal(projectBootstrap([]), null);
  });
});

describe("a sampled proof is recorded as one (KT-439)", () => {
  it("records the sample, how far it got, whether it worked first time, and a chain that verifies", async () => {
    const fx = repo({ ...makeProject(`echo '  ✓ src/a.test.ts (2 tests) 3ms'\necho '  ✓ src/b.test.ts (2 tests) 3ms'\nsleep 30`), "agentic.config.yaml": CONFIG });
    try {
      const loaded = await loadConfig(fx.root, TF);
      // 1.5 s, in minutes: the sample limit is policy, and a test cannot wait five of them.
      const config = { ...loaded, bootstrap: { ...loaded.bootstrap, repair: false, test_smoke_minutes: 0.025 } };
      await bootstrapProject({ terafactoryRoot: TF, root: fx.root, config, repair: false, deriveHoldouts: false, fromConfig: false, write: false, requireSandbox: false, who, trace: TRACE });
      const v = verifyEventChain(bootstrapLogPath(fx.root, TRACE));
      assert.ok(v.ok, JSON.stringify(v.breaks));
      const log = readBootstrapLog(fx.root, TRACE);
      const finished = log.at(-1)!.payload as { outcome: string; first_pass: boolean; repairs: number; baseline: Record<string, unknown> };
      assert.equal(finished.outcome, "green");
      assert.equal(finished.first_pass, true);
      assert.equal(finished.repairs, 0);
      assert.equal(finished.baseline["partial"], true);
      const live = projectBootstrap(log)!;
      const test = live.lanes[0]!.steps.find((s) => s.step === "test")!;
      assert.equal(test.state, "unfinished");
      assert.deepEqual(test.progress, { done: 2, unit: "files" });
      assert.equal(live.finished!.baseline!.partial, true);
    } finally {
      fx.cleanup();
    }
  });
});
