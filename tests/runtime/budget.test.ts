// W3-RUNNER-010. Budget ledger fold (design.md §11.4): pure
// sums over attempt.finished events, limit mapping from factory.budget.*,
// at-limit exhaustion, and persisted YAML validating against the frozen
// budget-ledger.schema.yaml contract.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { budgetLimitsFromConfig, foldBudgetLedgers, runLimitWords, writeBudgetLedgers, BudgetFoldError, type BudgetLimits } from "../../cli/src/runtime/budget.ts";
import type { EventEnvelope } from "../../cli/src/types/generated/events/envelope.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const CREATED_AT = "2026-09-26T10:00:00.000Z";
const NOW = new Date("2026-09-26T10:02:30.900Z"); // 150.9 s after creation
const NO_LIMITS: BudgetLimits = budgetLimitsFromConfig(undefined);

let seq = 0;
function event(type: string, payload: Record<string, unknown>, unitId?: string): EventEnvelope {
  seq += 1;
  return {
    schema_version: 1,
    event_id: `ev-${seq}`,
    ts: CREATED_AT,
    trace_id: "trace-budget",
    run_id: "run-budget",
    ...(unitId ? { unit_id: unitId } : {}),
    actor: { kind: "system", id: "test" },
    type,
    payload,
    prev_hash: null,
    content_hash: `h${seq}`,
  } as EventEnvelope;
}

function attempt(unitId: string, tokensIn: number, tokensOut: number, usd: number, durationMs?: number): EventEnvelope {
  return event("attempt.finished", { exit_code: 0, terminal_state: "completed", cost: { tokens_in: tokensIn, tokens_out: tokensOut, usd }, ...(durationMs !== undefined ? { duration_ms: durationMs } : {}) }, unitId);
}

const created = event("run.created", { source_key: "kanban:1" });

describe("budgetLimitsFromConfig (design.md §11.4)", () => {
  it("maps run and unit limits; max_runtime_minutes becomes seconds; unit has no wall-clock limit", () => {
    assert.deepEqual(
      budgetLimitsFromConfig({ max_tokens_per_run: 1000, max_cost_usd_per_run: 2, max_runtime_minutes: 30, tokens_per_ticket: 200, usd_per_ticket: 0.5 }),
      {
        run: { max_tokens: 1000, max_usd: 2, max_wall_clock_seconds: 1800 },
        unit: { max_tokens: 200, max_usd: 0.5, max_wall_clock_seconds: null },
      },
    );
  });

  it("absent limits are null (unbounded)", () => {
    assert.deepEqual(NO_LIMITS, {
      run: { max_tokens: null, max_usd: null, max_wall_clock_seconds: null },
      unit: { max_tokens: null, max_usd: null, max_wall_clock_seconds: null },
    });
  });
});

describe("foldBudgetLedgers (W3-RUNNER-010)", () => {
  it("sums tokens, usd, durations and attempts per unit and per run; missing duration counts 0", () => {
    const events = [
      created,
      event("unit.state_changed", { from: "queued", to: "planned" }, "U1"),
      event("unit.state_changed", { from: "queued", to: "planned" }, "U3"),
      attempt("U1", 60, 40, 0.01, 1500),
      attempt("U1", 30, 20, 0.02),
      attempt("U2", 5, 5, 0.1, 2600),
    ];
    const ledgers = foldBudgetLedgers(events, NO_LIMITS, NOW);

    assert.deepEqual(ledgers.run.spent, { tokens: 160, usd: 0.13, wall_clock_seconds: 150, attempts: 3 });
    assert.equal(ledgers.run.subject_id, "run-budget");
    assert.equal(ledgers.run.scope, "run");
    assert.equal(ledgers.run.exceeded, false);
    assert.equal("exceeded_reason" in ledgers.run, false);
    assert.deepEqual(ledgers.run.limits, { max_tokens: null, max_usd: null, max_wall_clock_seconds: null });

    assert.deepEqual(ledgers.units.get("U1")!.spent, { tokens: 150, usd: 0.03, wall_clock_seconds: 1, attempts: 2 });
    assert.deepEqual(ledgers.units.get("U2")!.spent, { tokens: 10, usd: 0.1, wall_clock_seconds: 2, attempts: 1 });
    assert.deepEqual(ledgers.units.get("U3")!.spent, { tokens: 0, usd: 0, wall_clock_seconds: 0, attempts: 0 });
    assert.equal(ledgers.units.get("U1")!.updated_at, NOW.toISOString());
  });

  it("sums many identical usd costs to the exact decimal total", () => {
    const events = [created, ...Array.from({ length: 16 }, (_, i) => attempt(`U${i}`, 50, 50, 0.01))];
    assert.equal(foldBudgetLedgers(events, NO_LIMITS, NOW).run.spent.usd, 0.16);
  });

  it("at-limit counts as exceeded; below-limit does not", () => {
    const events = [created, attempt("U1", 500, 500, 0.5)];
    const at = foldBudgetLedgers(events, budgetLimitsFromConfig({ max_tokens_per_run: 1000 }), NOW);
    assert.equal(at.run.exceeded, true);
    assert.equal(at.run.exceeded_reason, "max_tokens");
    const below = foldBudgetLedgers(events, budgetLimitsFromConfig({ max_tokens_per_run: 1001 }), NOW);
    assert.equal(below.run.exceeded, false);
  });

  it("reports the first tripped limit in max_tokens, max_usd, max_wall_clock_seconds order", () => {
    const events = [created, attempt("U1", 10, 0, 5)];
    const usdAndClock = foldBudgetLedgers(events, budgetLimitsFromConfig({ max_cost_usd_per_run: 1, max_runtime_minutes: 1 }), NOW);
    assert.equal(usdAndClock.run.exceeded_reason, "max_usd");
    const clockOnly = foldBudgetLedgers(events, budgetLimitsFromConfig({ max_runtime_minutes: 2 }), NOW);
    assert.equal(clockOnly.run.exceeded_reason, "max_wall_clock_seconds");
  });

  it("does not spend the run's time while every unit waits stopped for a person, and spends it again once one is recovered", () => {
    const at = (ts: string, e: EventEnvelope): EventEnvelope => ({ ...e, ts });
    const events = [
      created,
      at("2026-09-26T10:00:10.000Z", event("unit.state_changed", { from: "queued", to: "building" }, "U1")),
      at("2026-09-26T10:01:00.000Z", event("unit.state_changed", { from: "building", to: "halted" }, "U1")),
      at("2026-09-26T13:00:00.000Z", event("unit.state_changed", { from: "halted", to: "building" }, "U1")),
    ];
    const afterRecovery = foldBudgetLedgers(events, NO_LIMITS, new Date("2026-09-26T13:00:30.000Z"));
    assert.equal(afterRecovery.run.spent.wall_clock_seconds, 60 + 30, "one minute building before the stop, thirty seconds after the recovery; the three hours stopped are not counted");
    const stillStopped = foldBudgetLedgers(events.slice(0, 3), NO_LIMITS, new Date("2026-09-26T13:00:00.000Z"));
    assert.equal(stillStopped.run.spent.wall_clock_seconds, 60);
    const oneStillBuilding = foldBudgetLedgers([...events.slice(0, 3), at("2026-09-26T10:00:20.000Z", event("unit.state_changed", { from: "queued", to: "building" }, "U2"))], NO_LIMITS, new Date("2026-09-26T10:02:00.000Z"));
    assert.equal(oneStillBuilding.run.spent.wall_clock_seconds, 120, "another unit building keeps the run's clock running");
  });

  it("checks unit ledgers against per-ticket limits independently of the run", () => {
    const events = [created, attempt("U1", 150, 50, 0.01), attempt("U2", 10, 10, 0.6)];
    const ledgers = foldBudgetLedgers(events, budgetLimitsFromConfig({ tokens_per_ticket: 200, usd_per_ticket: 0.5 }), NOW);
    assert.equal(ledgers.units.get("U1")!.exceeded_reason, "max_tokens");
    assert.equal(ledgers.units.get("U2")!.exceeded_reason, "max_usd");
    assert.equal(ledgers.run.exceeded, false);
  });

  it("throws BudgetFoldError on a log with no run.created", () => {
    assert.throws(() => foldBudgetLedgers([attempt("U1", 1, 1, 0)], NO_LIMITS, NOW), BudgetFoldError);
  });
});

describe("runLimitWords (KT-512)", () => {
  it("names the limit a run hit and how far it got, in the unit the limit is set in", () => {
    const run = (limits: Parameters<typeof budgetLimitsFromConfig>[0]) => foldBudgetLedgers([created, attempt("U1", 300, 200, 2.5)], budgetLimitsFromConfig(limits), NOW).run;
    assert.equal(runLimitWords("max_wall_clock_seconds", run({ max_runtime_minutes: 2 })), "Run time: 3 of 2 minutes");
    assert.equal(runLimitWords("max_tokens", run({ max_tokens_per_run: 400 })), "Run tokens: 500 of 400");
    assert.equal(runLimitWords("max_usd", run({ max_cost_usd_per_run: 2 })), "Run cost: $2.50 of $2.00");
  });

  it("leaves a run unbounded when no run limit is set, as a hosted project's default", () => {
    const ledgers = foldBudgetLedgers([created, attempt("U1", 9_000_000, 9_000_000, 900)], budgetLimitsFromConfig({}), new Date("2026-09-27T10:00:00Z"));
    assert.equal(ledgers.run.exceeded, false);
  });
});

describe("writeBudgetLedgers — persisted contract", () => {
  it("writes run.yaml and units/<id>.yaml that validate against budget-ledger.schema.yaml", () => {
    const runDir = mkdtempSync(join(tmpdir(), "tera-budget-"));
    try {
      const validate = compileContract(buildAjv(), "budget-ledger.schema.yaml");
      const events = [created, attempt("U1", 600, 400, 0.25, 1200), attempt("U2", 1, 1, 0)];
      const ledgers = foldBudgetLedgers(events, budgetLimitsFromConfig({ max_tokens_per_run: 1000, tokens_per_ticket: 900 }), NOW);
      writeBudgetLedgers(runDir, ledgers);

      const run = parseYaml(readFileSync(join(runDir, "budget", "run.yaml"), "utf8"));
      assert.equal(validate(run), true, JSON.stringify(validate.errors));
      assert.deepEqual(run, ledgers.run);
      assert.equal(run.exceeded, true);
      for (const unitId of ["U1", "U2"]) {
        const unit = parseYaml(readFileSync(join(runDir, "budget", "units", `${unitId}.yaml`), "utf8"));
        assert.equal(validate(unit), true, JSON.stringify(validate.errors));
        assert.equal(unit.schema_version, 1);
      }
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
