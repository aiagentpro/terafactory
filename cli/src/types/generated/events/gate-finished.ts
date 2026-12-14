/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/gate-finished.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadGateFinished {
  gate_id: string;
  /**
   * FR-VERIFY-03 — the only four valid gate outcomes.
   */
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  evidence_id: string;
}
