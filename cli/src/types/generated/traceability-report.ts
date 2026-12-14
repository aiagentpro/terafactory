/* eslint-disable */
/**
 * Generated from factory/schema/contracts/traceability-report.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TraceabilityReport {
  schema_version: 1;
  unit_id: string;
  /**
   * FR-VERIFY-03 — the only four valid gate outcomes.
   */
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  reason: "all_must_covered" | "must_not_assessed" | "no_acceptance_criteria" | "criteria_not_mapped";
  must_total: number;
  must_covered: number;
  coverage: number;
  entries: {
    ac_id: string;
    priority: "must" | "should" | "could";
    check: string;
    check_ref?: string;
    status: "covered" | "not_assessed";
    drafted_by?: "inspector";
    reason?: "legacy_runtime_unconnected";
  }[];
  uncovered_must: string[];
}
