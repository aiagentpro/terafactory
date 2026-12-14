// The four gate outcomes (W2-CERT-003, FR-VERIFY-03, design.md §9.1).
// Anything a gate or host reports is narrowed here; there is no fifth
// value to fall back to, and `CONDITIONAL_PASS`/`SKIP` are not accepted.

import type { GateOutcome } from "../types/generated/vocabulary.ts";

/** Mirrors vocabulary.schema.yaml#/$defs/gate_outcome; a test keeps them identical. */
export const GATE_OUTCOMES: readonly GateOutcome[] = ["PASS", "FAIL", "INCONCLUSIVE", "NOT_RUN"];

export function isGateOutcome(value: unknown): value is GateOutcome {
  return typeof value === "string" && (GATE_OUTCOMES as readonly string[]).includes(value);
}

// Worst first: any FAIL fails a set of outcomes, PASS needs every one to pass.
const WORST_FIRST: readonly GateOutcome[] = ["FAIL", "INCONCLUSIVE", "NOT_RUN", "PASS"];

/** The outcome of several gates taken together; none is NOT_RUN. */
export function worstOutcome(outcomes: readonly GateOutcome[]): GateOutcome {
  return outcomes.length === 0 ? "NOT_RUN" : WORST_FIRST.find((o) => outcomes.includes(o))!;
}
