/* eslint-disable */
/**
 * Generated from factory/schema/contracts/error.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface ErrorEnvelope {
  ok: false;
  /**
   * A code registered in factory/guardrails.md §3, or a namespaced extension (certify.*, release.*, pack.*, authz.*) registered in the same PR that introduces it.
   *
   */
  failure_mode: string;
  trace_id: string;
  run_id?: string | null;
  unit_id?: string | null;
  attempt_no?: number | null;
  adapter?: string | null;
  /**
   * Redacted human-readable detail. Never a raw secret value.
   */
  detail?: string | null;
  recovery_actions?: ("resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision")[];
}
