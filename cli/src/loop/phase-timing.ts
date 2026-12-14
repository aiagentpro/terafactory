// Where a ticket's time goes (ADR-092, design.md "Where the time
// went"): the phases no other event times — preparing the workspace,
// drafting criteria, publishing, certification — each recorded as one
// unit.phase_timed event as it ends, measured on a monotonic clock so a
// wall-clock step during the phase never skews it.

import { redactText } from "../harness/redaction.ts";
import type { PayloadUnitPhaseTimed } from "../types/generated/events/unit-phase-timed.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";

export type TimedPhase = PayloadUnitPhaseTimed["phase"];

/** Records that `phase` of `unitId` took `durationMs`; a record that fails is logged and never holds the unit up. */
export function recordPhase(registry: Pick<RunRegistry, "recordUnitEvent" | "runTraceId">, unitId: string, phase: TimedPhase, durationMs: number, writer: Writer): void {
  try {
    registry.recordUnitEvent(unitId, "unit.phase_timed", { phase, duration_ms: Math.max(0, Math.round(durationMs)) }, writer);
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ event: "loop.phase_unrecorded", unit_id: unitId, phase, trace_id: registry.runTraceId, detail: redactText(err instanceof Error ? err.message : String(err)) })}\n`);
  }
}

/**
 * Starts timing `phase` of `unitId` now; the returned function records it
 * once, however many times it is called, so every way out of the phase may
 * call it.
 */
export function startPhase(registry: Pick<RunRegistry, "recordUnitEvent" | "runTraceId">, unitId: string, phase: TimedPhase, writer: Writer, clock: () => number = () => performance.now()): () => void {
  const started = clock();
  let recorded = false;
  return () => {
    if (recorded) return;
    recorded = true;
    recordPhase(registry, unitId, phase, clock() - started, writer);
  };
}
