// W3-RUNNER-010 (NFR-SCALE-01). Proves scheduling and accounting
// at 16 concurrent units: dispatchFrontier drives the real scheduler,
// registry and budget ledger with the account-free `none` client. Tests
// control completion order through deferred promises (released FIFO) and
// replay the event log afterwards, so "at every instant" is checked over
// every recorded state transition, not sampled.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { dispatchFrontier, SCHEDULER_WRITER, type DispatchOptions, type DispatchOutcome, type DispatchUnit } from "../../cli/src/loop/dispatch.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import { runUnitUntilMerged } from "../../cli/src/loop/run-until-merged.ts";
import { budgetLimitsFromConfig, type FactoryBudgetConfig } from "../../cli/src/runtime/budget.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";
import type { WipLimits } from "../../cli/src/loop/scheduler.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const UNIT_COUNT = 16;
const COST = { tokens_in: 60, tokens_out: 40, usd: 0.01 }; // 100 tokens per attempt
const DURATION_MS = 1500;
const HARNESS = "none";
const RUN_WRITER = { kind: "harness" as const, component: "none" };
const ELAPSED_MS = 90_000;
const REAL_TERAFACTORY_ROOT = resolve(import.meta.dirname, "../..");
const MAX_DRIVE_STEPS = 1000; // fails the test instead of hanging if dispatch stalls

function unitId(i: number): string {
  return `U${String(i + 1).padStart(2, "0")}`;
}

/** Older (higher age) first — so the scheduler's frontier order is U01, U02, … */
function independentUnits(): DispatchUnit[] {
  return Array.from({ length: UNIT_COUNT }, (_, i) => ({ unitId: unitId(i), dependsOn: [], predictedFiles: [], risk: "low" as const, age: UNIT_COUNT - i, harness: HARNESS }));
}

interface Deferred {
  readonly unitId: string;
  readonly resolve: () => void;
}

interface WipSnapshot {
  readonly per_station: Record<string, number>;
  readonly per_harness: Record<string, number>;
}

interface Harness {
  readonly registry: RunRegistry;
  readonly runDir: string;
  readonly consumerRoot: string;
  readonly started: string[];
  /** Persisted scheduler-state.yaml `wip_counts` as seen when each unit's runUnit started. */
  readonly wipAtStart: WipSnapshot[];
  maxBuilding: number;
  maxInFlight: number;
  inFlight: number;
  cleanup(): void;
}

interface RunOptions {
  readonly units?: readonly DispatchUnit[];
  readonly wipLimits?: WipLimits;
  readonly maxConcurrent?: number;
  readonly budget?: FactoryBudgetConfig;
  readonly failUnit?: string;
  readonly onStart?: (unitId: string, h: Harness) => void;
  /** Called after the first dispatch cycle settles, before any unit is released. */
  readonly afterFirstCycle?: (h: Harness) => void;
  /** Asserted against the building high-water mark after every transition the test double makes. */
  readonly maxBuildingAllowed?: number;
}

interface ScenarioResult {
  readonly h: Harness;
  readonly outcome?: DispatchOutcome;
  readonly error?: unknown;
  /** Units whose runUnit had not settled when dispatchFrontier rejected. */
  readonly inFlightAtError?: number;
  readonly dispatchOpts: DispatchOptions;
}

function buildingCount(registry: RunRegistry): number {
  return [...registry.units.values()].filter((u) => u.state === "building").length;
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function runScenario(opts: RunOptions): Promise<ScenarioResult> {
  const runDir = mkdtempSync(join(tmpdir(), "tera-dispatch-run-"));
  const consumerRoot = mkdtempSync(join(tmpdir(), "tera-dispatch-consumer-"));
  const registry = RunRegistry.create(runDir, "kanban:scale-16", SCHEDULER_WRITER);
  const units = opts.units ?? independentUnits();
  for (const u of units) registry.transitionUnit(u.unitId, "planned", SCHEDULER_WRITER);

  const h: Harness = {
    registry,
    runDir,
    consumerRoot,
    started: [],
    wipAtStart: [],
    maxBuilding: 0,
    maxInFlight: 0,
    inFlight: 0,
    cleanup: () => {
      rmSync(runDir, { recursive: true, force: true });
      rmSync(consumerRoot, { recursive: true, force: true });
    },
  };
  const observe = (): void => {
    h.maxBuilding = Math.max(h.maxBuilding, buildingCount(registry));
    h.maxInFlight = Math.max(h.maxInFlight, h.inFlight);
    if (opts.maxBuildingAllowed !== undefined) assert.ok(h.maxBuilding <= opts.maxBuildingAllowed, `high-water mark ${h.maxBuilding} building exceeds ${opts.maxBuildingAllowed}`);
  };

  const client = new NoneHarnessClient({ cost: COST, durationMs: DURATION_MS });
  const pending: Deferred[] = [];
  const runUnit = async (id: string): Promise<void> => {
    h.started.push(id);
    h.wipAtStart.push((readYaml(join(runDir, "scheduler-state.yaml")) as { wip_counts: WipSnapshot }).wip_counts);
    h.inFlight += 1;
    assert.equal(registry.unit(id)?.state, "building", `${id} must be building when runUnit starts`);
    observe();
    opts.onStart?.(id, h);
    try {
      await new Promise<void>((resolve) => pending.push({ unitId: id, resolve }));
      if (id === opts.failUnit) throw Object.assign(new Error(`seeded failure in ${id}`), { failureMode: "harness_unavailable" });
      const result = await client.run(id, "/unused-worktree", "/unused-prompt.md", "digest");
      registry.recordAttempt(
        id,
        { exitCode: result.exit_code, terminalState: result.terminal_state, cost: { tokensIn: result.cost.tokens_in, tokensOut: result.cost.tokens_out, usd: result.cost.usd }, filesWritten: result.files_written, durationMs: result.duration_ms },
        RUN_WRITER,
      );
      registry.transitionUnit(id, "verifying", RUN_WRITER);
      observe();
    } finally {
      h.inFlight -= 1;
    }
  };

  const createdTs = readEventLog(eventsPath(runDir)).find((e) => e.type === "run.created")!.ts;
  const dispatchOpts: DispatchOptions = {
    registry,
    runDir,
    consumerRoot,
    units,
    wipLimits: opts.wipLimits ?? {},
    ...(opts.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
    budgetLimits: budgetLimitsFromConfig(opts.budget),
    runUnit,
    now: () => new Date(Date.parse(createdTs) + ELAPSED_MS),
  };

  let outcome: DispatchOutcome | undefined;
  let error: unknown;
  let inFlightAtError: number | undefined;
  let finished = false;
  const done = dispatchFrontier(dispatchOpts).then(
    (o) => {
      outcome = o;
      finished = true;
    },
    (err: unknown) => {
      error = err;
      inFlightAtError = h.inFlight;
      finished = true;
    },
  );
  await flush();
  opts.afterFirstCycle?.(h);
  for (let step = 0; !finished; step++) {
    assert.ok(step < MAX_DRIVE_STEPS, "dispatch stalled");
    const next = pending.shift();
    if (next) next.resolve();
    await flush();
  }
  await done;
  return {
    h,
    dispatchOpts,
    ...(outcome !== undefined ? { outcome } : {}),
    ...(finished && outcome === undefined ? { error, ...(inFlightAtError !== undefined ? { inFlightAtError } : {}) } : {}),
  };
}

function mustOutcome(r: ScenarioResult): DispatchOutcome {
  assert.ok(r.outcome, `dispatchFrontier rejected: ${String(r.error)}`);
  return r.outcome;
}

/** Replays unit.state_changed events and returns the peak number of units in `building` at any point. */
function peakBuildingFromEvents(runDir: string): number {
  const states = new Map<string, string>();
  let peak = 0;
  for (const e of readEventLog(eventsPath(runDir))) {
    if (e.type !== "unit.state_changed" || !e.unit_id) continue;
    states.set(e.unit_id, (e.payload as { to: string }).to);
    peak = Math.max(peak, [...states.values()].filter((s) => s === "building").length);
  }
  return peak;
}

function readYaml(path: string): Record<string, unknown> {
  return parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function haltEntries(consumerRoot: string): string[] {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

function assertAllVerifying(h: Harness, ids: readonly string[]): void {
  for (const id of ids) assert.equal(h.registry.unit(id)?.state, "verifying", `${id} should reach verifying`);
}

describe("dispatchFrontier — 16 concurrent units (W3-RUNNER-010, NFR-SCALE-01)", () => {
  it("admits all 16 independent units in the first cycle and ledgers equal the exact per-attempt sums", async () => {
    const r = await runScenario({
      maxConcurrent: 16,
      afterFirstCycle: (hh) => assert.equal(hh.started.length, UNIT_COUNT, "all 16 admitted in the first cycle"),
    });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      const ids = independentUnits().map((u) => u.unitId);
      assertAllVerifying(h, ids);
      assert.deepEqual([...outcome.completed].sort(), ids);
      assert.deepEqual(outcome.failed, []);
      assert.deepEqual(outcome.unadmitted, []);
      assert.equal(outcome.budgetExceeded, undefined);
      assert.equal(h.maxInFlight, UNIT_COUNT);

      const validate = compileContract(buildAjv(), "budget-ledger.schema.yaml");
      const run = readYaml(join(h.runDir, "budget", "run.yaml"));
      assert.equal(validate(run), true, JSON.stringify(validate.errors));
      assert.deepEqual(run.spent, { tokens: 1600, usd: 0.16, wall_clock_seconds: ELAPSED_MS / 1000, attempts: 16 });
      assert.equal(run.exceeded, false);
      for (const id of ids) {
        const unit = readYaml(join(h.runDir, "budget", "units", `${id}.yaml`));
        assert.equal(validate(unit), true, JSON.stringify(validate.errors));
        assert.deepEqual(unit.spent, { tokens: 100, usd: 0.01, wall_clock_seconds: 1, attempts: 1 });
      }
      // The final cycle runs with nothing in flight, so no slot is held.
      assert.deepEqual((readYaml(join(h.runDir, "scheduler-state.yaml")) as { wip_counts: WipSnapshot }).wip_counts, { per_station: { building: 0 }, per_harness: {} });
      assert.deepEqual(haltEntries(h.consumerRoot), []);
    } finally {
      h.cleanup();
    }
  });

  it("never has more than per_harness/per_station allows building, admitting in frontier order", async () => {
    const r = await runScenario({ wipLimits: { perStation: { building: 4 }, perHarness: { [HARNESS]: 3 } }, maxBuildingAllowed: 3 });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      const ids = independentUnits().map((u) => u.unitId);
      assert.ok(h.maxBuilding <= 3, `observed ${h.maxBuilding} building`);
      assert.equal(peakBuildingFromEvents(h.runDir), 3, "the limit is actually reached, not trivially satisfied");
      assert.deepEqual(outcome.admittedOrder, ids);
      assert.equal(outcome.completed.length, UNIT_COUNT);
      assertAllVerifying(h, ids);

      // Persisted wip_counts equal the in-flight counts the cycle admitted against:
      // the first cycle starts empty; every later cycle follows one settle, leaving 2 in flight.
      assert.equal(h.wipAtStart.length, UNIT_COUNT);
      h.wipAtStart.forEach((wip, i) => {
        const expected = i < 3 ? { per_station: { building: 0 }, per_harness: {} } : { per_station: { building: 2 }, per_harness: { [HARNESS]: 2 } };
        assert.deepEqual(wip, expected, `wip_counts when ${h.started[i]} started`);
      });
    } finally {
      h.cleanup();
    }
  });

  it("binds on per_station.building alone when no harness limit is set", async () => {
    const r = await runScenario({ wipLimits: { perStation: { building: 2 } }, maxBuildingAllowed: 2 });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      assert.equal(peakBuildingFromEvents(h.runDir), 2);
      assert.equal(outcome.completed.length, UNIT_COUNT);
      assertAllVerifying(h, outcome.admittedOrder);
    } finally {
      h.cleanup();
    }
  });

  it("never has more than max_concurrent units in flight", async () => {
    const r = await runScenario({
      maxConcurrent: 5,
      maxBuildingAllowed: 5,
      afterFirstCycle: (hh) => assert.equal(hh.started.length, 5),
    });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      assert.equal(h.maxInFlight, 5);
      assert.ok(peakBuildingFromEvents(h.runDir) <= 5);
      assert.equal(outcome.completed.length, UNIT_COUNT);
      assertAllVerifying(h, outcome.admittedOrder);
    } finally {
      h.cleanup();
    }
  });

  it("admits a chained unit only after its dependency reached verifying", async () => {
    const units: DispatchUnit[] = [];
    for (let c = 0; c < 4; c++) {
      for (let k = 0; k < 4; k++) {
        units.push({ unitId: `C${c}-${k}`, dependsOn: k === 0 ? [] : [`C${c}-${k - 1}`], predictedFiles: [], risk: "low", age: 0, harness: HARNESS });
      }
    }
    const r = await runScenario({
      units,
      onStart: (id, hh) => {
        const dep = units.find((u) => u.unitId === id)!.dependsOn[0];
        if (dep) assert.equal(hh.registry.unit(dep)?.state, "verifying", `${id} admitted before ${dep} reached verifying`);
      },
      afterFirstCycle: (hh) => assert.deepEqual([...hh.started].sort(), ["C0-0", "C1-0", "C2-0", "C3-0"]),
    });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      assert.equal(outcome.completed.length, UNIT_COUNT);
      assertAllVerifying(h, units.map((u) => u.unitId));
    } finally {
      h.cleanup();
    }
  });

  it("stops admitting once the run budget is exhausted, writes one budget_exceeded HALT, and a re-dispatch writes no second one", async () => {
    const r = await runScenario({ budget: { max_tokens_per_run: 1000 }, wipLimits: { perStation: { building: 4 } }, maxBuildingAllowed: 4 });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      assert.equal(outcome.budgetExceeded, "max_tokens");
      // 10 attempts reach the 1000-token limit; the 3 still in flight finish.
      assert.equal(outcome.completed.length, 13);
      assert.equal(outcome.admittedOrder.length, 13);
      const planned = [...h.registry.units.values()].filter((u) => u.state === "planned").map((u) => u.unit_id);
      assert.equal(planned.length, 3);
      assert.deepEqual([...outcome.unadmitted].sort(), [...planned].sort());

      const halts = haltEntries(h.consumerRoot);
      assert.equal(halts.length, 1);
      assert.match(halts[0]!, /failure_mode: "budget_exceeded"/);
      assert.match(halts[0]!, /exceeded_reason: "max_tokens"/);
      assert.match(halts[0]!, new RegExp(`trace_id: "${readEventLog(eventsPath(h.runDir))[0]!.trace_id}"`));

      const run = readYaml(join(h.runDir, "budget", "run.yaml"));
      assert.equal(run.exceeded, true);
      assert.equal(run.exceeded_reason, "max_tokens");
      assert.deepEqual(run.spent, { tokens: 1300, usd: 0.13, wall_clock_seconds: ELAPSED_MS / 1000, attempts: 13 });

      // A second call on the exhausted run (fresh process state) admits nothing and writes no second entry.
      const again = await dispatchFrontier(r.dispatchOpts);
      assert.deepEqual(again.admittedOrder, []);
      assert.equal(again.budgetExceeded, "max_tokens");
      assert.deepEqual([...again.unadmitted].sort(), [...planned].sort());
      assert.equal(haltEntries(h.consumerRoot).length, 1);
    } finally {
      h.cleanup();
    }
  });

  it("records a typed runUnit rejection without crashing the line or touching the unit's state", async () => {
    const r = await runScenario({ failUnit: "U05", maxConcurrent: 16 });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      const traceId = readEventLog(eventsPath(h.runDir))[0]!.trace_id;
      assert.deepEqual(outcome.failed, [{ unitId: "U05", failure_mode: "harness_unavailable", trace_id: traceId, message: "seeded failure in U05" }]);
      assert.equal(outcome.completed.length, UNIT_COUNT - 1);
      assert.equal(h.registry.unit("U05")?.state, "building");
      assertAllVerifying(h, outcome.completed);
    } finally {
      h.cleanup();
    }
  });

  it("frees a failed unit's slot so the rest still drain under per_station.building: 1", async () => {
    const r = await runScenario({ failUnit: "U01", wipLimits: { perStation: { building: 1 } } });
    const { h } = r;
    try {
      const outcome = mustOutcome(r);
      assert.deepEqual(
        outcome.failed.map((f) => f.unitId),
        ["U01"],
      );
      const rest = independentUnits()
        .map((u) => u.unitId)
        .filter((id) => id !== "U01");
      assertAllVerifying(h, rest);
      assert.deepEqual(outcome.unadmitted, []);
    } finally {
      h.cleanup();
    }
  });

  it("settles every in-flight runUnit before a dispatch-loop error propagates", async () => {
    const r = await runScenario({
      wipLimits: { perStation: { building: 4 } },
      afterFirstCycle: (hh) => {
        assert.equal(hh.inFlight, 4);
        // A non-empty directory where run.yaml goes makes the next ledger write throw.
        const target = join(hh.runDir, "budget", "run.yaml");
        rmSync(target, { force: true });
        mkdirSync(join(target, "blocker"), { recursive: true });
      },
    });
    try {
      assert.equal(r.outcome, undefined);
      assert.ok(r.error instanceof Error, "the ledger write error propagates");
      assert.equal(r.inFlightAtError, 0, "no runUnit is orphaned");
      assert.equal(r.h.started.length, 4, "nothing is admitted after the error");
    } finally {
      r.h.cleanup();
    }
  });

  it("survives a runUnit that throws synchronously and classifies an untyped error as unclassified", async () => {
    const registryDir = mkdtempSync(join(tmpdir(), "tera-dispatch-sync-"));
    try {
      const registry = RunRegistry.create(registryDir, "kanban:sync", SCHEDULER_WRITER);
      registry.transitionUnit("S1", "planned", SCHEDULER_WRITER);
      const outcome = await dispatchFrontier({
        registry,
        runDir: registryDir,
        consumerRoot: registryDir,
        units: [{ unitId: "S1", dependsOn: [], predictedFiles: [], risk: "low", age: 0, harness: HARNESS }],
        wipLimits: {},
        budgetLimits: budgetLimitsFromConfig(undefined),
        runUnit: () => {
          throw new Error("sync boom");
        },
      });
      assert.deepEqual(outcome.failed, [{ unitId: "S1", failure_mode: "unclassified", trace_id: readEventLog(eventsPath(registryDir))[0]!.trace_id, message: "sync boom" }]);
      assert.deepEqual(outcome.completed, []);
    } finally {
      rmSync(registryDir, { recursive: true, force: true });
    }
  });
});

describe("dispatchFrontier composed with runUnitUntilMerged (NFR-SCALE-01, real driver)", () => {
  it("drives 16 units through the real run-until-merged loop with git=none and the none client", async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "tera-dispatch-repo-"));
    const runDir = mkdtempSync(join(tmpdir(), "tera-dispatch-composed-run-"));
    try {
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repoRoot });
      // A unit worktree always starts from its base; the pre-publish secret scan diffs against it.
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: repoRoot });
      writeFileSync(join(repoRoot, "agentic.config.yaml"), "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
      writeFileSync(join(repoRoot, "prompt.md"), "Do the unit.");
      const registry = RunRegistry.create(runDir, "kanban:scale-16-composed", SCHEDULER_WRITER);
      const units = independentUnits();
      for (const u of units) registry.transitionUnit(u.unitId, "planned", SCHEDULER_WRITER);
      const client = new NoneHarnessClient({ cost: COST, durationMs: DURATION_MS });
      const HARNESS_LIMIT = 4;

      const outcome = await dispatchFrontier({
        registry,
        runDir,
        consumerRoot: repoRoot,
        units,
        wipLimits: { perHarness: { [HARNESS]: HARNESS_LIMIT } },
        maxConcurrent: UNIT_COUNT,
        budgetLimits: budgetLimitsFromConfig(undefined),
        runUnit: (id) =>
          runUnitUntilMerged({
            unitId: id,
            worktree: repoRoot,
            promptPath: join(repoRoot, "prompt.md"),
            branch: `unit/${id}`,
            base: "main",
            prTitle: id,
            prBody: id,
            harness: client,
            policyDigest: "sha256:none",
            gitImpl: "none",
            repoRoot,
            consumerRoot: repoRoot,
            maxAttempts: 1,
            autoMerge: false,
            registry,
            writer: RUN_WRITER,
            terafactoryRoot: REAL_TERAFACTORY_ROOT,
          }),
      });

      const ids = units.map((u) => u.unitId);
      assert.deepEqual(outcome.failed, []);
      assert.deepEqual([...outcome.completed].sort(), ids);
      for (const id of ids) assert.equal(registry.unit(id)?.state, "verifying", `${id} should reach verifying`);
      assert.ok(peakBuildingFromEvents(runDir) <= HARNESS_LIMIT);
      const attempts = readEventLog(eventsPath(runDir)).filter((e) => e.type === "attempt.finished");
      assert.equal(attempts.length, UNIT_COUNT);
      for (const e of attempts) assert.equal((e.payload as { duration_ms?: number }).duration_ms, DURATION_MS);
      const spent = readYaml(join(runDir, "budget", "run.yaml")).spent as { tokens: number; usd: number; attempts: number };
      assert.deepEqual({ tokens: spent.tokens, usd: spent.usd, attempts: spent.attempts }, { tokens: 1600, usd: 0.16, attempts: 16 });
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
