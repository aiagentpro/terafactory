/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/release-rolled-back.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadReleaseRolledBack {
  environment: string;
  to_revision: string;
  reason: string;
}
