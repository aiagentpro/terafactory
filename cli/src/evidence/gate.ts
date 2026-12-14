// Gate producer wrapper (W2-CERT-001/003, FR-VERIFY-01/03). The only way a gate
// terafactory runs hands back a result: the evidence record is persisted
// first, so a caller can never act on an outcome that was not recorded.

import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { GateOutcome } from "../types/generated/vocabulary.ts";
import { redactText } from "../harness/redaction.ts";
import type { EvidenceDraft, EvidenceStore } from "./store.ts";
import { GATE_OUTCOMES, isGateOutcome } from "./outcome.ts";

export interface GateRunResult {
  readonly outcome: GateOutcome;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly artifacts?: EvidenceRecord["artifacts"];
}

/** Everything about the execution except what only the run itself determines. */
export type GateContext = Omit<EvidenceDraft, "outcome" | "started_at" | "finished_at" | "summary" | "artifacts">;

/**
 * Runs `gate` and returns its evidence record as persisted. A gate that
 * throws, or answers outside PASS/FAIL/INCONCLUSIVE/NOT_RUN, is recorded as
 * INCONCLUSIVE (it ran but could not decide, design.md §9.1) with the
 * redacted reason as its summary; the error is not rethrown.
 * EvidenceStoreError from the write itself propagates — no record, no result.
 */
export async function runGate(
  store: EvidenceStore,
  context: GateContext,
  gate: () => Promise<GateRunResult>,
  now: () => Date = () => new Date(),
): Promise<EvidenceRecord> {
  const started_at = now().toISOString();
  let result: GateRunResult;
  try {
    result = await gate();
    // A gate that answers outside the vocabulary produced malformed output: it ran but did not decide.
    if (!isGateOutcome(result.outcome)) {
      result = { outcome: "INCONCLUSIVE", summary: { error: `gate returned ${JSON.stringify(result.outcome)}, not one of ${GATE_OUTCOMES.join("/")}` } };
    }
  } catch (cause) {
    result = { outcome: "INCONCLUSIVE", summary: { error: redactText(cause instanceof Error ? cause.message : String(cause)) } };
  }
  return store.write({
    ...context,
    outcome: result.outcome,
    started_at,
    finished_at: now().toISOString(),
    ...(result.summary ? { summary: { ...result.summary } } : {}),
    ...(result.artifacts ? { artifacts: result.artifacts } : {}),
  });
}
