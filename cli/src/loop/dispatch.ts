// Frontier dispatcher (W3-RUNNER-010, FR-EXEC-04, NFR-SCALE-01).
// Design: docs/design.md §11.3 steps 1–3, §11.4. Each cycle: fold and
// persist the budget ledgers, refuse admission once the run ledger is
// exhausted, otherwise ask computeSchedule which `planned` units to admit
// under WIP limits, move each to `building` and start it through the
// caller's `runUnit` port without awaiting. Re-cycles whenever an
// in-flight unit settles; returns when nothing is in flight and nothing
// is admissible.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { haltLogDir } from "../audit/chain-verifier.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import { foldBudgetLedgers, writeBudgetLedgers, type BudgetLimits, type ExceededReason } from "../runtime/budget.ts";
import { readEventLog } from "./event-log.ts";
import { eventsPath, type RunRegistry, type UnitProjection } from "./run-registry.ts";
import { computeSchedule, toSchedulerState, writeSchedulerState, type SchedulableUnit, type WipLimits } from "./scheduler.ts";
import type { Writer } from "./state-machine.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { PayloadAttemptFinished } from "../types/generated/events/attempt-finished.ts";

/** A unit's static plan data; its state always comes from the registry. */
export type DispatchUnit = Omit<SchedulableUnit, "state" | "observedFiles">;

export interface DispatchOptions {
  readonly registry: RunRegistry;
  /** The same directory the registry was created on. */
  readonly runDir: string;
  readonly consumerRoot: string;
  readonly units: readonly DispatchUnit[];
  readonly wipLimits: WipLimits;
  /** factory.max_concurrent — cap on units in flight at once. */
  readonly maxConcurrent?: number;
  readonly budgetLimits: BudgetLimits;
  /** Drives one admitted unit (already `building`) to its next resting state. */
  readonly runUnit: (unitId: string) => Promise<unknown>;
  readonly now?: () => Date;
}

/** A `runUnit` rejection, typed per CLAUDE.md E.1; the unit's state is whatever `runUnit` left it in. */
export interface DispatchFailure {
  readonly unitId: string;
  readonly failure_mode: string;
  readonly trace_id: string;
  readonly message: string;
}

export interface DispatchOutcome {
  readonly admittedOrder: readonly string[];
  readonly completed: readonly string[];
  readonly failed: readonly DispatchFailure[];
  /** Units still `planned` when dispatch returned (budget stop, failed dependency, conflict). */
  readonly unadmitted: readonly string[];
  readonly budgetExceeded?: ExceededReason;
}

export const SCHEDULER_WRITER: Writer = { kind: "system", component: "scheduler" };
const BUDGET_EXCEEDED = "budget_exceeded";
const BUILDING_STATION = "building";
const UNCLASSIFIED_FAILURE = "unclassified";

type WipCounts = { perStation: Record<string, number>; perHarness: Record<string, number> };

// Only units whose runUnit is still in flight hold a slot: a settled or
// failed unit is no longer occupying the agent, whatever state it is in.
function wipCountsFrom(units: ReadonlyMap<string, UnitProjection>, harnessOf: ReadonlyMap<string, string>, inFlight: Iterable<string>): WipCounts {
  const perStation: Record<string, number> = { [BUILDING_STATION]: 0 };
  const perHarness: Record<string, number> = {};
  for (const unitId of inFlight) {
    if (units.get(unitId)?.state === BUILDING_STATION) perStation[BUILDING_STATION] = (perStation[BUILDING_STATION] ?? 0) + 1;
    const harness = harnessOf.get(unitId);
    if (harness !== undefined) perHarness[harness] = (perHarness[harness] ?? 0) + 1;
  }
  return { perStation, perHarness };
}

function observedFilesFrom(events: readonly EventEnvelope[]): Map<string, readonly string[]> {
  const observed = new Map<string, readonly string[]>();
  for (const event of events) {
    if (event.type !== "attempt.finished" || !event.unit_id) continue;
    const files = (event.payload as unknown as PayloadAttemptFinished).files_written;
    if (files) observed.set(event.unit_id, files);
  }
  return observed;
}

/** The typed failure mode an error carries, or "unclassified" (CLAUDE.md E.1). */
export function failureModeOf(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const { failureMode, failure_mode: snake, reason } = err as { failureMode?: unknown; failure_mode?: unknown; reason?: unknown };
    for (const candidate of [failureMode, snake, reason]) {
      if (typeof candidate === "string" && candidate.length > 0) return candidate;
    }
  }
  return UNCLASSIFIED_FAILURE;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Decided from the persisted halt log, not process memory, so a second
// dispatch call on an exhausted run never writes a duplicate entry.
function hasBudgetHalt(consumerRoot: string, runId: string): boolean {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return false;
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .some((f) => {
      const entry = parseYaml(readFileSync(join(dir, f), "utf8")) as { failure_mode?: unknown; context?: { run_id?: unknown } } | null;
      return entry?.failure_mode === BUDGET_EXCEEDED && entry.context?.run_id === runId;
    });
}

/**
 * Dispatches the dependency frontier concurrently until it drains or the
 * run budget is exhausted. Budget exhaustion writes at most one
 * `budget_exceeded` halt-log entry per run and lets in-flight units
 * finish. A `runUnit` rejection is recorded as a typed failure in
 * `failed`, frees its slot, and never crashes the line. An error thrown
 * by the dispatch loop itself (event read, fold, write, transition) is
 * rethrown only after every in-flight `runUnit` has settled.
 */
export async function dispatchFrontier(opts: DispatchOptions): Promise<DispatchOutcome> {
  const now = opts.now ?? (() => new Date());
  const harnessOf = new Map(opts.units.map((u) => [u.unitId, u.harness]));
  const inFlight = new Map<string, Promise<void>>();
  const admittedOrder: string[] = [];
  const completed: string[] = [];
  const failed: DispatchFailure[] = [];
  let budgetExceeded: ExceededReason | undefined;
  let traceId = "";

  const start = (unitId: string): void => {
    let running: Promise<unknown>;
    try {
      running = opts.runUnit(unitId);
    } catch (err) {
      running = Promise.reject(err); // a synchronous throw is the same failure as a rejection
    }
    const settled = Promise.resolve(running).then(
      () => {
        completed.push(unitId);
      },
      (err: unknown) => {
        failed.push({ unitId, failure_mode: failureModeOf(err), trace_id: traceId, message: errorMessage(err) });
      },
    );
    inFlight.set(
      unitId,
      settled.finally(() => inFlight.delete(unitId)),
    );
  };

  try {
    for (;;) {
      const events = readEventLog(eventsPath(opts.runDir));
      const ledgers = foldBudgetLedgers(events, opts.budgetLimits, now());
      writeBudgetLedgers(opts.runDir, ledgers);
      const created = events.find((e) => e.type === "run.created")!; // fold throws without it
      traceId = created.trace_id;

      if (ledgers.run.exceeded && budgetExceeded === undefined) {
        budgetExceeded = ledgers.run.exceeded_reason!;
        if (!hasBudgetHalt(opts.consumerRoot, created.run_id)) {
          writeHaltLogEntry(opts.consumerRoot, {
            failureMode: BUDGET_EXCEEDED,
            traceId: created.trace_id,
            context: { run_id: created.run_id, exceeded_reason: budgetExceeded, detail: "run budget ledger exhausted; no further units admitted" },
          });
        }
      }

      if (budgetExceeded === undefined) {
        const registryUnits = opts.registry.units;
        const observed = observedFilesFrom(events);
        const wipCounts = wipCountsFrom(registryUnits, harnessOf, inFlight.keys());
        const schedulable: SchedulableUnit[] = opts.units.map((u) => {
          const files = observed.get(u.unitId);
          return { ...u, state: registryUnits.get(u.unitId)?.state ?? "queued", ...(files ? { observedFiles: files } : {}) };
        });
        const output = computeSchedule({
          units: schedulable,
          wipCounts,
          wipLimits: opts.wipLimits,
          ...(opts.maxConcurrent !== undefined ? { maxConcurrent: Math.max(0, opts.maxConcurrent - inFlight.size) } : {}),
        });
        writeSchedulerState(opts.runDir, toSchedulerState(opts.registry.run.run_id, output, wipCounts, now()));
        for (const unitId of output.admitted) {
          opts.registry.transitionUnit(unitId, "building", SCHEDULER_WRITER);
          admittedOrder.push(unitId);
          start(unitId);
        }
      }

      if (inFlight.size === 0) break;
      await Promise.race(inFlight.values());
    }
  } catch (err) {
    await Promise.allSettled([...inFlight.values()]);
    throw err;
  }

  const finalUnits = opts.registry.units;
  const unadmitted = opts.units.filter((u) => finalUnits.get(u.unitId)?.state === "planned").map((u) => u.unitId);
  return { admittedOrder, completed, failed, unadmitted, ...(budgetExceeded !== undefined ? { budgetExceeded } : {}) };
}
