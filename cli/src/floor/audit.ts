// Floor access audit (W7-AUTH-003, design.md §13.4, FR-PERSONA-03).
// Sensitive reads and operator actions are events on the run's own
// chained log, so they reconcile with everything else the run did and
// are covered by the same tamper check. A read is recorded before its
// data leaves the server: if the record cannot be written, nothing is read.

import { appendEvent, readEventLog } from "../loop/event-log.ts";
import { runEventsPath } from "../audit/event-chain.ts";
import { join } from "node:path";

import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import type { Identity } from "./auth.ts";
import type { Capability } from "./authz.ts";
import type { PayloadOperatorAction } from "../types/generated/events/operator-action.ts";

export type SensitiveFieldClass = "transcript" | "evidence_full" | "policy" | "source" | "code";

/** Which matrix row governs each audited field class. */
export const SENSITIVE_CLASS_OF: Readonly<Partial<Record<Capability, SensitiveFieldClass>>> = {
  redacted_transcript: "transcript",
  gate_evidence: "evidence_full",
  policy: "policy",
  estate_source: "source",
};

function runTrace(consumerRoot: string, runId: string): string {
  return readEventLog(runEventsPath(consumerRoot, runId))[0]?.trace_id ?? newTraceId();
}

export interface SensitiveRead {
  readonly runId: string;
  readonly unitId?: string | null;
  readonly view: string;
  readonly fieldClass: SensitiveFieldClass;
  readonly target?: string | null;
}

// A page re-reads a building unit every few seconds; the same person reading the same thing again within this is one read.
export const SENSITIVE_READ_WINDOW_MS = 5 * 60_000;
// Remembered reads kept at most; past it, those older than the window are forgotten.
const MAX_REMEMBERED_READS = 10_000;
// Per floor process: when each (reader, roles, run, unit, view, field class, target) was last recorded.
const lastRecorded = new Map<string, number>();

/** Forgets every remembered read, so the next of each is recorded; for tests. */
export function forgetRecordedReads(): void {
  lastRecorded.clear();
}

/**
 * Appends operator.sensitive_read for `who`; throws (and the caller sends
 * nothing) if it cannot. The same reader, with the same roles, reading the
 * same field class of the same target in the same view within
 * SENSITIVE_READ_WINDOW_MS of its last record is that read again, and
 * records nothing more.
 */
export function recordSensitiveRead(consumerRoot: string, who: Identity, read: SensitiveRead, now: number = Date.now()): void {
  const key = [consumerRoot, who.id, [...who.roles].sort().join(","), read.runId, read.unitId ?? "", read.view, read.fieldClass, read.target ?? ""].join("\u0000");
  const last = lastRecorded.get(key);
  if (last !== undefined && now - last < SENSITIVE_READ_WINDOW_MS) return;
  appendEvent(runEventsPath(consumerRoot, read.runId), {
    schema_version: 1,
    event_id: newTraceId(),
    ts: new Date(now).toISOString(),
    trace_id: runTrace(consumerRoot, read.runId),
    run_id: read.runId,
    unit_id: read.unitId ?? null,
    actor: { kind: "operator", id: who.id },
    type: "operator.sensitive_read",
    payload: { view: read.view, field_class: read.fieldClass, roles: [...who.roles], target: read.target ?? null },
  });
  // Remembered only once recorded: a read whose record failed is recorded when it is tried again.
  if (lastRecorded.size >= MAX_REMEMBERED_READS) for (const [k, t] of lastRecorded) if (now - t >= SENSITIVE_READ_WINDOW_MS) lastRecorded.delete(k);
  lastRecorded.set(key, now);
}

/**
 * Appends operator.sensitive_read for `who` taking the code away (ADR-114)
 * to the repository's own chained log, since no run is read; throws (and
 * the caller sends nothing) if it cannot.
 */
export function recordCodeDownload(consumerRoot: string, who: Identity, read: RepositoryRead, now: Date = new Date()): void {
  appendRepositoryRead(codeReadsPath(consumerRoot), "repository", "code", who, read, now);
}

export interface RepositoryRead { readonly view: string; readonly target: string; readonly traceId: string }

export function appendRepositoryRead(path: string, runId: string, fieldClass: SensitiveFieldClass, who: Identity, read: RepositoryRead, now: Date): void {
  appendEvent(path, {
    schema_version: 1,
    event_id: newTraceId(),
    ts: now.toISOString(),
    trace_id: read.traceId,
    run_id: runId,
    unit_id: null,
    actor: { kind: "operator", id: who.id },
    type: "operator.sensitive_read",
    payload: { view: read.view, field_class: fieldClass, roles: [...who.roles], target: read.target },
  });
}

/** The repository's log of code downloads. */
export function codeReadsPath(consumerRoot: string): string {
  return join(runtimeDir(consumerRoot), "code", "reads", "events.jsonl");
}

export interface OperatorActionRecord {
  readonly runId: string;
  readonly unitId?: string | null;
  /** The schema's own vocabulary (operator-action.schema.yaml), so a new action is added in one place. */
  readonly action: PayloadOperatorAction["action"];
  readonly target?: string | null;
  readonly outcome: string;
}
/** Appends operator_action with the person's roles (none for the author of a reply on the tracker), for every action an application service takes on their behalf. */
/** Appends operator_action with the person's roles, for every action an application service takes on their behalf. */
export function recordOperatorAction(consumerRoot: string, who: Identity | Pick<Identity, "id" | "roles">, act: OperatorActionRecord): void {
  appendEvent(runEventsPath(consumerRoot, act.runId), {
    schema_version: 1,
    event_id: newTraceId(),
    ts: new Date().toISOString(),
    trace_id: runTrace(consumerRoot, act.runId),
    run_id: act.runId,
    unit_id: act.unitId ?? null,
    actor: { kind: "operator", id: who.id },
    type: "operator_action",
    payload: { action: act.action, target: act.target ?? null, outcome: act.outcome, roles: [...who.roles] },
  });
}
