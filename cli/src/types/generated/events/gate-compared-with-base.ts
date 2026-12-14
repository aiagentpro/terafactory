/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/gate-compared-with-base.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadGateComparedWithBase {
  gate_id: string;
  subject: {
    commit: string;
    tree: string;
    base: string;
  };
  detailed: boolean;
  /**
   * @maxItems 50
   */
  failures: string[];
  unit_evidence_digest: string;
  base_evidence_digest: string;
}
