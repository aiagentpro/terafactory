/* eslint-disable */
/**
 * Generated from factory/schema/contracts/run.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * One intake source (ticket assignment, brief, spec, or policy event) through to run.terminal. Owns a budget ledger and zero or more units.
 *
 */
export interface Run {
  schema_version: 1;
  /**
   * ULID.
   */
  run_id: string;
  /**
   * '<kind>:<external id>' — enforced unique for idempotent intake (FR-INTAKE-01).
   */
  source_key: string;
  policy_digest?: string;
  status: "in_progress" | "terminal";
  terminal_state?: "released" | "halted" | "superseded" | null;
  budget?: {
    tokens_used?: number;
    usd_used?: number;
    wall_clock_seconds?: number;
  };
  unit_ids?: string[];
  created_at: string;
  ended_at?: string | null;
}
