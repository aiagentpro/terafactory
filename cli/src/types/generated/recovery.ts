/* eslint-disable */
/**
 * Generated from factory/schema/contracts/recovery.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface RecoveryRecord {
  schema_version: 1;
  recovery_id: string;
  unit_id: string;
  run_id: string;
  trace_id: string;
  action: "resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision";
  reason?: string;
  requested_by: {
    kind: "system" | "operator" | "harness" | "pack" | "adapter";
    id: string;
  };
  halted_from?:
    | "queued"
    | "planned"
    | "building"
    | "verifying"
    | "certified"
    | "releasing"
    | "released"
    | "halted"
    | "superseded";
  attempt_no_before?: number;
  refused: boolean;
  refused_code?: "recovery_no_relevant_change";
  effect?: "resumed" | "environment_repaired" | "replanned" | "policy_changed_reverified" | "superseded";
  decided_at: string;
}
