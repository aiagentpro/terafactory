// The run registry (W3-CORE-008, design.md §7.5). Ties the event log,
// the unit/run state machine, and atomic projection writes together:
// every mutation is (1) validated against the frozen state machine,
// (2) appended to events.jsonl, (3) folded into run.yaml/units/*.yaml
// projections written atomically. `resume()` rebuilds a registry purely
// from events.jsonl, so a crash at any point between (2) and (3) is
// invisible after restart — the projection is just regenerated. Other
// processes write the same log (the floor stops and recovers units while
// the loop runs them), so every mutation re-reads the log and validates
// against it under the log's lock.

import { basename, dirname, join } from "node:path";
import { mkdirSync } from "node:fs";
import { stringify as stringifyYaml } from "yaml";
import { appendEvent, appendEventWhileLocked, eventLogLockPath, readEventLog, type NewEvent } from "./event-log.ts";
import { withFileLock } from "../runtime/file-lock.ts";
import { defaultRecovery } from "./halt-codes.ts";
import type { RecoveryAction } from "../types/generated/vocabulary.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { transitionUnit, endRun, type Writer } from "./state-machine.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { UnitState, RunTerminalState, UsdSource } from "../types/generated/vocabulary.ts";
import type { PayloadGateFinished } from "../types/generated/events/gate-finished.ts";
import type { Question } from "../types/generated/events/unit-halted.ts";
import type { PayloadGateInvalidated } from "../types/generated/events/gate-invalidated.ts";
import type { PayloadMergeQueued } from "../types/generated/events/merge-queued.ts";
import type { PayloadMergeRebased } from "../types/generated/events/merge-rebased.ts";
import type { PayloadMergeMerged } from "../types/generated/events/merge-merged.ts";
import type { PayloadCertifyDecided } from "../types/generated/events/certify-decided.ts";
import type { PayloadLearnDeltaWritten } from "../types/generated/events/learn-delta-written.ts";
import type { PayloadLearnFailed } from "../types/generated/events/learn-failed.ts";
import type { PayloadNotifySent } from "../types/generated/events/notify-sent.ts";
import type { PayloadNotifyFailed } from "../types/generated/events/notify-failed.ts";
import type { PayloadUnitDecomposed } from "../types/generated/events/unit-decomposed.ts";
import type { PayloadUnitPrOpened } from "../types/generated/events/unit-pr-opened.ts";
import type { PayloadAttemptStarted } from "../types/generated/events/attempt-started.ts";
import type { PayloadHarnessActivity } from "../types/generated/events/harness-activity.ts";
import type { PayloadInspectionFinished } from "../types/generated/events/inspection-finished.ts";
import type { PayloadContextUnavailable } from "../types/generated/events/context-unavailable.ts";
import type { PayloadRoutingDecided } from "../types/generated/events/routing-decided.ts";
import type { PayloadHarnessHook } from "../types/generated/events/harness-hook.ts";
import type { PayloadIntakeReceived } from "../types/generated/events/intake-received.ts";
import type { PayloadIntakeDuplicateIgnored } from "../types/generated/events/intake-duplicate-ignored.ts";
import type { PayloadIntakeWriteback } from "../types/generated/events/intake-writeback.ts";
import type { PayloadIntakeRelationshipChanged } from "../types/generated/events/intake-relationship-changed.ts";
import type { PayloadAttemptFeedback } from "../types/generated/events/attempt-feedback.ts";
import type { PayloadIntakeCriteriaApproved } from "../types/generated/events/intake-criteria-approved.ts";
import type { PayloadIntakeFixFiled } from "../types/generated/events/intake-fix-filed.ts";
import type { PayloadIntakeClarified } from "../types/generated/events/intake-clarified.ts";
import type { PayloadIntakeAsked } from "../types/generated/events/intake-asked.ts";
import type { PayloadUnitGivenBack } from "../types/generated/events/unit-given-back.ts";
import type { PayloadGateComparedWithBase } from "../types/generated/events/gate-compared-with-base.ts";
import type { PayloadCertifyExceptionGranted } from "../types/generated/events/certify-exception-granted.ts";
import type { PayloadUnitMergedWithException } from "../types/generated/events/unit-merged-with-exception.ts";
import type { PayloadUnitMerged } from "../types/generated/events/unit-merged.ts";
import type { PayloadAgentLimited } from "../types/generated/events/agent-limited.ts";
import type { PayloadUnitWaiting } from "../types/generated/events/unit-waiting.ts";
import type { PayloadUnitPhaseTimed } from "../types/generated/events/unit-phase-timed.ts";
import type { PayloadUnitPackagesInstalled } from "../types/generated/events/unit-packages-installed.ts";
import type { PayloadAgentOutput } from "../types/generated/events/agent-output.ts";
import type { PayloadAgentPlanUpdated } from "../types/generated/events/agent-plan-updated.ts";
import type { PayloadPlanTriaged } from "../types/generated/events/plan-triaged.ts";
import { factoryBuild } from "../runtime/version.ts";

/** Unit-scoped events that are not state transitions or attempts, keyed by type to their frozen payload contract. */
export interface UnitEventPayloads {
  "merge.queued": PayloadMergeQueued;
  "merge.rebased": PayloadMergeRebased;
  "merge.merged": PayloadMergeMerged;
  "gate.invalidated": PayloadGateInvalidated;
  "gate.finished": PayloadGateFinished;
  "certify.decided": PayloadCertifyDecided;
  "learn.delta_written": PayloadLearnDeltaWritten;
  "learn.failed": PayloadLearnFailed;
  "notify.sent": PayloadNotifySent;
  "notify.failed": PayloadNotifyFailed;
  "unit.decomposed": PayloadUnitDecomposed;
  "plan.triaged": PayloadPlanTriaged;
  "unit.pr_opened": PayloadUnitPrOpened;
  "attempt.started": PayloadAttemptStarted;
  "attempt.feedback": PayloadAttemptFeedback;
  "agent.output": PayloadAgentOutput;
  "agent.plan_updated": PayloadAgentPlanUpdated;
  "harness.activity": PayloadHarnessActivity;
  "harness.hook": PayloadHarnessHook;
  "inspection.finished": PayloadInspectionFinished;
  "context.unavailable": PayloadContextUnavailable;
  "routing.decided": PayloadRoutingDecided;
  "unit.given_back": PayloadUnitGivenBack;
  "gate.compared_with_base": PayloadGateComparedWithBase;
  "certify.exception_granted": PayloadCertifyExceptionGranted;
  "unit.merged_with_exception": PayloadUnitMergedWithException;
  "unit.merged": PayloadUnitMerged;
  "agent.limited": PayloadAgentLimited;
  "unit.waiting": PayloadUnitWaiting;
  "unit.phase_timed": PayloadUnitPhaseTimed;
  "unit.packages_installed": PayloadUnitPackagesInstalled;
}
export type UnitEventType = keyof UnitEventPayloads;

/** Run-scoped events (no unit), keyed by type to their payload contract. */
export interface RunEventPayloads {
  "intake.received": PayloadIntakeReceived;
  "intake.duplicate_ignored": PayloadIntakeDuplicateIgnored;
  "intake.writeback": PayloadIntakeWriteback;
  "intake.relationship_changed": PayloadIntakeRelationshipChanged;
  "intake.criteria_approved": PayloadIntakeCriteriaApproved;
  "intake.fix_filed": PayloadIntakeFixFiled;
  "intake.clarified": PayloadIntakeClarified;
  "intake.asked": PayloadIntakeAsked;
}
export type RunEventType = keyof RunEventPayloads;

export interface RunProjection {
  readonly run_id: string;
  readonly source_key: string;
  readonly status: "in_progress" | "terminal";
  readonly terminal_state: RunTerminalState | null;
  readonly unit_ids: readonly string[];
}

export interface UnitProjection {
  readonly unit_id: string;
  readonly run_id: string;
  readonly state: UnitState;
  readonly halted_from: UnitState | null;
  readonly attempts_count: number;
}

function toActor(writer: Writer): EventEnvelope["actor"] {
  return { kind: writer.kind, id: writer.component };
}

/** The run's append-only event log — the one input every projection (units, budget ledgers) is folded from. */
export function eventsPath(runDir: string): string {
  return join(runDir, "events.jsonl");
}
/**
 * The factory index (design.md §8.2): `.terafactory/runtime/events.jsonl`
 * receives only run.created and run.terminal, so the floor lists runs
 * without opening every run directory. Null when `runDir` is not under a
 * `runs/` directory (tests and ad-hoc registries have no index).
 */
export function factoryIndexPath(runDir: string): string | null {
  const runsDir = dirname(runDir);
  return basename(runsDir) === "runs" ? join(dirname(runsDir), "events.jsonl") : null;
}
const INDEXED_TYPES: ReadonlySet<string> = new Set(["run.created", "run.terminal"]);

function runYamlPath(runDir: string): string {
  return join(runDir, "run.yaml");
}
function unitYamlPath(runDir: string, unitId: string): string {
  return join(runDir, "units", `${unitId}.yaml`);
}

function foldRun(events: readonly EventEnvelope[]): RunProjection {
  let runId = "";
  let sourceKey = "";
  let status: "in_progress" | "terminal" = "in_progress";
  let terminalState: RunTerminalState | null = null;
  const unitIds = new Set<string>();

  for (const event of events) {
    runId = event.run_id;
    if (event.unit_id) unitIds.add(event.unit_id);
    if (event.type === "run.created") {
      sourceKey = (event.payload as { source_key: string }).source_key;
    } else if (event.type === "run.terminal") {
      status = "terminal";
      terminalState = (event.payload as { terminal_state: RunTerminalState }).terminal_state;
    }
  }
  return { run_id: runId, source_key: sourceKey, status, terminal_state: terminalState, unit_ids: [...unitIds] };
}

function foldUnits(events: readonly EventEnvelope[]): Map<string, UnitProjection> {
  const units = new Map<string, UnitProjection>();
  for (const event of events) {
    if (!event.unit_id) continue;
    if (event.type === "unit.state_changed") {
      const { to } = event.payload as { from: UnitState; to: UnitState };
      const prior = units.get(event.unit_id);
      units.set(event.unit_id, {
        unit_id: event.unit_id,
        run_id: event.run_id,
        state: to,
        halted_from: to === "halted" ? (prior?.state ?? null) : (prior?.halted_from ?? null),
        attempts_count: prior?.attempts_count ?? 0,
      });
    } else if (event.type === "attempt.finished") {
      const prior = units.get(event.unit_id);
      if (prior) units.set(event.unit_id, { ...prior, attempts_count: prior.attempts_count + 1 });
    }
  }
  return units;
}

export class RunRegistry {
  private events: EventEnvelope[];

  private constructor(
    private readonly runDir: string,
    private readonly traceId: string,
    events: EventEnvelope[],
  ) {
    this.events = events;
  }

  /** Starts a brand new run and appends its run.created event. */
  static create(runDir: string, sourceKey: string, writer: Writer, policyDigest?: string, options: { readonly runId?: string } = {}): RunRegistry {
    // Intake reserves the run id before creating the run, so a crash in between resumes under the same id.
    const runId = options.runId ?? newTraceId();
    const traceId = newTraceId();
    const registry = new RunRegistry(runDir, traceId, []);
    registry.append(
      { schema_version: 1, event_id: newTraceId(), ts: new Date().toISOString(), trace_id: traceId, run_id: runId, actor: toActor(writer), type: "run.created", payload: policyDigest ? { source_key: sourceKey, policy_digest: policyDigest } : { source_key: sourceKey } },
    );
    return registry;
  }

  /** Rebuilds a registry purely from events.jsonl — the crash-safe resume path. */
  static resume(runDir: string): RunRegistry {
    const events = readEventLog(eventsPath(runDir));
    const traceId = events[0]?.trace_id ?? newTraceId();
    const registry = new RunRegistry(runDir, traceId, events);
    registry.rewriteProjections();
    return registry;
  }

  /** The id of the latest event in the run's log — what a write-back record reflects (FR-INTAKE-03). */
  get lastEventId(): string {
    const last = this.events[this.events.length - 1];
    if (!last) throw new Error("run has no events");
    return last.event_id;
  }

  /** The run's trace id — every halt-log entry for this run carries it (CLAUDE.md F.1). */
  get runTraceId(): string {
    return this.traceId;
  }

  get run(): RunProjection {
    return foldRun(this.events);
  }

  get units(): ReadonlyMap<string, UnitProjection> {
    return foldUnits(this.events);
  }

  /** The unit's events so far, oldest first, as this process last read them. */
  unitEvents(unitId: string): readonly EventEnvelope[] {
    return this.events.filter((e) => e.unit_id === unitId);
  }

  unit(unitId: string): UnitProjection | undefined {
    return this.units.get(unitId);
  }

  /** Re-reads the log, picking up what other processes appended (a stop or recovery from the floor). */
  refresh(): void {
    this.events = readEventLog(eventsPath(this.runDir));
  }

  /**
   * Runs one mutation holding the log's lock, against the log as it is
   * now: a transition another process already made is seen, never
   * overwritten by a stale in-memory view.
   */
  private mutate(fn: () => void): void {
    mkdirSync(this.runDir, { recursive: true }); // a new run's directory holds its lock file
    withFileLock(eventLogLockPath(eventsPath(this.runDir)), () => {
      this.refresh();
      fn();
    });
    this.rewriteProjections();
  }

  /** Validates the transition against the frozen state machine, then appends + reprojects. */
  transitionUnit(unitId: string, to: UnitState, writer: Writer): void {
    this.mutate(() => this.transitionLocked(unitId, to, writer));
  }

  /**
   * Halts a unit with a typed HALT (design.md §8.3 unit.halted): the state
   * change and the code, gate, loop count and the recovery the guardrails
   * name for it, under one lock hold so no reader sees one without the other.
   */
  recordHalt(unitId: string, halt: { readonly code: string; readonly gate?: string | null; readonly loopCount?: number; readonly recovery?: readonly RecoveryAction[]; readonly question?: Question; readonly limit?: string; readonly firstChange?: boolean; readonly mergeHere?: boolean; readonly checksUnrun?: boolean; readonly documentsPending?: boolean }, writer: Writer): void {
    this.mutate(() => {
      this.transitionLocked(unitId, "halted", writer);
      const named = halt.recovery ?? defaultRecovery(halt.code);
      // Held only by checks the machine kept from deciding: checking it again comes first, not correcting the ticket.
      // Held only by its documents: once they are confirmed, checking again is the step.
      const recovery = (halt.checksUnrun || halt.documentsPending) && named.includes("repair_environment") ? ["repair_environment" as const, ...named.filter((a) => a !== "repair_environment")] : named;
      this.appendLocked({
        schema_version: 1, event_id: newTraceId(), ts: new Date().toISOString(), trace_id: this.traceId, run_id: this.run.run_id, unit_id: unitId,
        actor: toActor(writer), type: "unit.halted",
        payload: { halt_code: halt.code, gate: halt.gate ?? null, loop_count: halt.loopCount ?? 0, recovery_actions: recovery.length > 0 ? [...recovery] : ["resume"], ...(halt.question ? { question: halt.question } : {}), ...(halt.limit ? { limit: halt.limit } : {}), ...(halt.firstChange ? { first_change: true as const } : {}), ...(halt.mergeHere ? { merge_here: true as const } : {}), ...(halt.checksUnrun ? { checks_unrun: true as const } : {}), ...(halt.documentsPending ? { documents_pending: true as const } : {}), factory_build: factoryBuild() },
      });
    });
  }

  private transitionLocked(unitId: string, to: UnitState, writer: Writer): void {
    const from = this.unit(unitId)?.state ?? "queued";
    transitionUnit(from, to, writer); // throws InvalidTransitionError if illegal
    this.appendLocked({
      schema_version: 1,
      event_id: newTraceId(),
      ts: new Date().toISOString(),
      trace_id: this.traceId,
      run_id: this.run.run_id,
      unit_id: unitId,
      actor: toActor(writer),
      type: "unit.state_changed",
      payload: { from, to },
    });
  }

  /** Records one harness attempt's outcome (design.md §11.1 step 5) — folds into `attempts_count` via foldUnits. */
  recordAttempt(
    unitId: string,
    attempt: { exitCode: number | null; terminalState: string; cost?: { tokensIn: number; tokensOut: number; usd: number; usdReported?: boolean; usdSource?: UsdSource }; filesWritten?: readonly string[]; durationMs?: number },
    writer: Writer,
  ): void {
    this.append({
      schema_version: 1,
      event_id: newTraceId(),
      ts: new Date().toISOString(),
      trace_id: this.traceId,
      run_id: this.run.run_id,
      unit_id: unitId,
      // The run-wide number of the attempt that just ended, so the floor can keep each attempt's cost apart.
      attempt_no: (this.unit(unitId)?.attempts_count ?? 0) + 1,
      actor: toActor(writer),
      type: "attempt.finished",
      payload: {
        exit_code: attempt.exitCode,
        terminal_state: attempt.terminalState,
        ...(attempt.cost ? { cost: { tokens_in: attempt.cost.tokensIn, tokens_out: attempt.cost.tokensOut, usd: attempt.cost.usd, ...(attempt.cost.usdReported !== undefined ? { usd_reported: attempt.cost.usdReported } : {}), ...(attempt.cost.usdSource ? { usd_source: attempt.cost.usdSource } : {}) } } : {}),
        ...(attempt.durationMs !== undefined ? { duration_ms: attempt.durationMs } : {}),
        ...(attempt.filesWritten ? { files_written: [...attempt.filesWritten] } : {}),
      },
    });
  }

  /** Appends one typed unit-scoped event (merge queue, gate reruns); it changes no projection field. `attemptNo` names the attempt it belongs to, when it belongs to one. */
  recordUnitEvent<T extends UnitEventType>(unitId: string, type: T, payload: UnitEventPayloads[T], writer: Writer, attemptNo?: number | null): void {
    this.append({
      schema_version: 1,
      event_id: newTraceId(),
      ts: new Date().toISOString(),
      trace_id: this.traceId,
      run_id: this.run.run_id,
      unit_id: unitId,
      ...(attemptNo != null ? { attempt_no: attemptNo } : {}),
      actor: toActor(writer),
      type,
      payload: { ...payload },
    });
  }

  /** Appends one typed run-scoped event (intake); it changes no projection field. */
  recordRunEvent<T extends RunEventType>(type: T, payload: RunEventPayloads[T], writer: Writer): void {
    this.append({
      schema_version: 1,
      event_id: newTraceId(),
      ts: new Date().toISOString(),
      trace_id: this.traceId,
      run_id: this.run.run_id,
      actor: toActor(writer),
      type,
      payload: { ...payload },
    });
  }

  endRun(terminalState: RunTerminalState, writer: Writer): void {
    endRun(this.run.status, terminalState); // throws if the run is already terminal
    this.append({
      schema_version: 1,
      event_id: newTraceId(),
      ts: new Date().toISOString(),
      trace_id: this.traceId,
      run_id: this.run.run_id,
      actor: toActor(writer),
      type: "run.terminal",
      payload: { terminal_state: terminalState },
    });
  }

  private append(event: NewEvent): void {
    this.mutate(() => this.appendLocked(event));
  }

  /** Appends while the caller holds the log's lock (see mutate). */
  private appendLocked(event: NewEvent): void {
    const full = appendEventWhileLocked(eventsPath(this.runDir), event);
    this.events.push(full);
    const index = factoryIndexPath(this.runDir);
    // After the run's own append: the run log is the source of truth, the index only a listing aid (its own lock).
    if (index && INDEXED_TYPES.has(event.type)) appendEvent(index, event);
  }

  private rewriteProjections(): void {
    atomicWriteFileSync(runYamlPath(this.runDir), stringifyYaml(this.run));
    const units = this.units;
    if (units.size > 0) mkdirSync(join(this.runDir, "units"), { recursive: true });
    for (const [unitId, projection] of units) {
      atomicWriteFileSync(unitYamlPath(this.runDir, unitId), stringifyYaml(projection));
    }
  }
}
