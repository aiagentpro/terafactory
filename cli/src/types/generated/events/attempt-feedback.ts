/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/attempt-feedback.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadAttemptFeedback {
  reason:
    | "did_not_complete"
    | "unit_plan_invalid"
    | "no_change"
    | "gates_failed"
    | "checks_failed"
    | "proofs_revised"
    | "evidence_added"
    | "stop_invalid";
  next_attempt_no: number;
  cause?: "change" | "inspector" | "agent" | "pr_checks" | "ticket";
  failed?: string[];
  text: string;
  revealed?: string[];
}
