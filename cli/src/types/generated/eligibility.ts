/* eslint-disable */
/**
 * Generated from factory/schema/contracts/eligibility.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface EligibilityDecision {
  schema_version: 1;
  eligibility_id: string;
  subject: {
    commit: string;
    tree: string;
  };
  certificate_id: string;
  environment: string;
  policy: {
    ref: string;
    digest: string;
  };
  decision: "PASS" | "FAIL";
  reasons: {
    code:
      | "certificate_missing"
      | "certificate_stale"
      | "certificate_not_certified"
      | "env_mode_manual"
      | "env_mode_two_person"
      | "attestation_missing"
      | "freshness_expired"
      | "ok";
    detail: string;
  }[];
  attestations?: {
    rule_id: string;
    revision: string;
    evidence_digest: string;
    provider: string;
  }[];
  decided_at: string;
}
