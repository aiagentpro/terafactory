/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/certify-exception-granted.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadCertifyExceptionGranted {
  exception_id: string;
  gate_id: string;
  subject: {
    commit: string;
    tree: string;
    base: string;
  };
  policy_digest: string;
  unit_evidence_digest: string;
  base_evidence_digest: string;
  fix: string;
  /**
   * @minItems 1
   * @maxItems 2
   */
  granted_by: [string] | [string, string];
  effective: boolean;
  expires_at: string;
  digest: string;
}
