// Cumulative budget ledger (W3-RUNNER-010, FR-RUN-03, NFR-SCALE-01).
// Design: docs/design.md §11.4. A pure projection over the run's event
// log — every ledger is refolded from `attempt.finished` events, so there
// is no counter to drift and no reset path (recovery never resets spend).
// Rendered to the frozen `budget-ledger.schema.yaml` contract.

import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { stringify as stringifyYaml } from "yaml";
import { atomicWriteFileSync } from "./atomic-write.ts";
import type { BudgetLedger } from "../types/generated/budget-ledger.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { PayloadAttemptFinished } from "../types/generated/events/attempt-finished.ts";
import type { TerafactoryProjectProfile } from "../types/generated/config/agentic.config.ts";

export type FactoryBudgetConfig = NonNullable<NonNullable<TerafactoryProjectProfile["factory"]>["budget"]>;
export type ExceededReason = NonNullable<BudgetLedger["exceeded_reason"]>;

/** A null limit is unbounded. */
export interface LedgerLimits {
  readonly max_tokens: number | null;
  readonly max_usd: number | null;
  readonly max_wall_clock_seconds: number | null;
}

export interface BudgetLimits {
  readonly run: LedgerLimits;
  readonly unit: LedgerLimits;
}

export interface BudgetLedgers {
  readonly run: BudgetLedger;
  readonly units: ReadonlyMap<string, BudgetLedger>;
}

export class BudgetFoldError extends Error {
  readonly failure_mode = "budget_fold_invalid_log";
  constructor(message: string) {
    super(message);
    this.name = "BudgetFoldError";
  }
}

// USD is summed in integer micro-dollars so N identical per-attempt costs
// fold to the exact decimal total instead of accumulating float drift.
const MICRO_USD_PER_USD = 1_000_000;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

// Check order fixes which reason is reported when several limits trip at once.
const LIMIT_CHECK_ORDER: readonly ExceededReason[] = ["max_tokens", "max_usd", "max_wall_clock_seconds"];

/** Maps `factory.budget.*` to run- and unit-scoped limits (design.md §11.4); an absent key is unbounded. */
export function budgetLimitsFromConfig(budget: FactoryBudgetConfig | undefined): BudgetLimits {
  return {
    run: {
      max_tokens: budget?.max_tokens_per_run ?? null,
      max_usd: budget?.max_cost_usd_per_run ?? null,
      max_wall_clock_seconds: budget?.max_runtime_minutes !== undefined ? budget.max_runtime_minutes * SECONDS_PER_MINUTE : null,
    },
    unit: {
      max_tokens: budget?.tokens_per_ticket ?? null,
      max_usd: budget?.usd_per_ticket ?? null,
      max_wall_clock_seconds: null,
    },
  };
}

interface Spend {
  tokens: number;
  microUsd: number;
  durationMs: number;
  attempts: number;
}

function emptySpend(): Spend {
  return { tokens: 0, microUsd: 0, durationMs: 0, attempts: 0 };
}

function addAttempt(spend: Spend, payload: PayloadAttemptFinished): void {
  spend.tokens += (payload.cost?.tokens_in ?? 0) + (payload.cost?.tokens_out ?? 0);
  spend.microUsd += Math.round((payload.cost?.usd ?? 0) * MICRO_USD_PER_USD);
  spend.durationMs += payload.duration_ms ?? 0;
  spend.attempts += 1;
}

// At-limit counts as exceeded: spent == limit leaves no room for another attempt.
function firstExceeded(spent: BudgetLedger["spent"], limits: LedgerLimits): ExceededReason | undefined {
  const spentFor: Record<ExceededReason, number> = { max_tokens: spent.tokens, max_usd: spent.usd, max_wall_clock_seconds: spent.wall_clock_seconds };
  return LIMIT_CHECK_ORDER.find((reason) => {
    const limit = limits[reason];
    return limit !== null && spentFor[reason] >= limit;
  });
}

function toLedger(scope: BudgetLedger["scope"], subjectId: string, spend: Spend, wallClockSeconds: number, limits: LedgerLimits, now: Date): BudgetLedger {
  const spent = { tokens: spend.tokens, usd: spend.microUsd / MICRO_USD_PER_USD, wall_clock_seconds: wallClockSeconds, attempts: spend.attempts };
  const reason = firstExceeded(spent, limits);
  return {
    schema_version: 1,
    scope,
    subject_id: subjectId,
    spent,
    limits: { ...limits },
    exceeded: reason !== undefined,
    ...(reason !== undefined ? { exceeded_reason: reason } : {}),
    updated_at: now.toISOString(),
  };
}

// A unit in one of these states is waiting for nobody but a person, or is over.
const NOT_WORKING = new Set(["halted", "merged", "released", "superseded"]);

/**
 * Milliseconds since `run.created` in which at least one unit was not halted
 * or finished, so the hours a stopped unit waits for a person to recover it
 * are not spent against the run's time (a hosted run outlives that wait).
 */
function workingMs(events: readonly EventEnvelope[], createdTs: string, now: Date): number {
  const states = new Map<string, string>();
  const working = (): boolean => states.size === 0 || [...states.values()].some((s) => !NOT_WORKING.has(s));
  let total = 0;
  let since = Date.parse(createdTs);
  let isWorking = true;
  for (const event of events) {
    if (event.unit_id && !states.has(event.unit_id) && event.type !== "unit.state_changed") states.set(event.unit_id, "queued");
    if (event.type === "unit.state_changed" && event.unit_id) {
      const at = Date.parse(event.ts);
      if (isWorking) total += Math.max(0, at - since);
      since = Math.max(since, at);
      states.set(event.unit_id, String((event.payload as { to?: unknown }).to));
      isWorking = working();
    }
  }
  if (isWorking) total += Math.max(0, now.getTime() - since);
  return total;
}

/**
 * Folds the run ledger and one ledger per unit seen in `events`. Run
 * wall-clock is the time the run was working since `run.created` (not the
 * time every unit sat stopped); unit wall-clock is the
 * sum of that unit's attempt durations. Throws BudgetFoldError when the
 * log has no `run.created` event (no run to account against).
 */
export function foldBudgetLedgers(events: readonly EventEnvelope[], limits: BudgetLimits, now: Date): BudgetLedgers {
  const created = events.find((e) => e.type === "run.created");
  if (!created) throw new BudgetFoldError("event log has no run.created event");

  const runSpend = emptySpend();
  const unitSpend = new Map<string, Spend>();
  for (const event of events) {
    if (!event.unit_id) continue;
    let spend = unitSpend.get(event.unit_id);
    if (!spend) {
      spend = emptySpend();
      unitSpend.set(event.unit_id, spend);
    }
    if (event.type !== "attempt.finished") continue;
    const payload = event.payload as unknown as PayloadAttemptFinished;
    addAttempt(spend, payload);
    addAttempt(runSpend, payload);
  }

  const runWallClock = Math.floor(workingMs(events, created.ts, now) / MS_PER_SECOND);
  const units = new Map<string, BudgetLedger>();
  for (const [unitId, spend] of unitSpend) {
    units.set(unitId, toLedger("unit", unitId, spend, Math.floor(spend.durationMs / MS_PER_SECOND), limits.unit, now));
  }
  return { run: toLedger("run", created.run_id, runSpend, runWallClock, limits.run, now), units };
}

/** The run limit a stop hit, in words, with how far the run got: "Run time: 245 of 240 minutes". */
export function runLimitWords(reason: ExceededReason, ledger: BudgetLedger): string {
  const spent = ledger.spent;
  const max = ledger.limits;
  switch (reason) {
    case "max_wall_clock_seconds":
      return `Run time: ${Math.ceil(spent.wall_clock_seconds / SECONDS_PER_MINUTE)} of ${Math.round((max.max_wall_clock_seconds ?? 0) / SECONDS_PER_MINUTE)} minutes`;
    case "max_tokens":
      return `Run tokens: ${spent.tokens} of ${max.max_tokens ?? 0}`;
    case "max_usd":
      return `Run cost: $${spent.usd.toFixed(2)} of $${(max.max_usd ?? 0).toFixed(2)}`;
  }
}

export function budgetDir(runDir: string): string {
  return join(runDir, "budget");
}

/** Atomically writes `<runDir>/budget/run.yaml` and `<runDir>/budget/units/<unit_id>.yaml`. */
export function writeBudgetLedgers(runDir: string, ledgers: BudgetLedgers): void {
  const unitsDir = join(budgetDir(runDir), "units");
  mkdirSync(unitsDir, { recursive: true });
  atomicWriteFileSync(join(budgetDir(runDir), "run.yaml"), stringifyYaml(ledgers.run));
  for (const [unitId, ledger] of ledgers.units) {
    atomicWriteFileSync(join(unitsDir, `${unitId}.yaml`), stringifyYaml(ledger));
  }
}
