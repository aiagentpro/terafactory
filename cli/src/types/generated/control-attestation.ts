/* eslint-disable */
/**
 * Generated from factory/schema/contracts/control-attestation.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface ControlAttestation {
  schema_version: 1;
  attestation_id: string;
  rule_id: string;
  role: string;
  by: string;
  subject: {
    commit: string;
    tree: string;
  };
  note?: string;
  at: string;
  content_hash: string;
}
