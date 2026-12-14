/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/gate-invalidated.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadGateInvalidated {
  gate_id: string;
  evidence_id: string;
  reason: "base_changed" | "policy_changed" | "input_changed" | "narrow_run";
}
