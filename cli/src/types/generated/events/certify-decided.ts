/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/certify-decided.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadCertifyDecided {
  verdict: "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
  certificate_id?: string | null;
  self_certified: boolean;
  certificate_digest?: string;
  signed?: boolean;
  assurance?: string;
  independence?: "different_vendor" | "different_session" | "none";
  reasons?: {
    kind:
      | "control_not_proven"
      | "no_required_gates"
      | "unsigned_refused"
      | "gate_fail"
      | "gate_inconclusive"
      | "gate_not_run"
      | "criteria_missing"
      | "inspection_not_independent"
      | "inspection_claim_contradicted"
      | "model_not_as_asked"
      | "criterion_not_assessed"
      | "criterion_test_not_found"
      | "criterion_no_test_report"
      | "criterion_not_independent"
      | "criterion_passes_on_base"
      | "criterion_check_fail"
      | "criterion_check_inconclusive"
      | "criterion_check_not_run";
    gate_id?: string;
    ac_id?: string;
    test?: string;
    control_id?: string;
    asked?: string;
    ran?: string;
  }[];
}
