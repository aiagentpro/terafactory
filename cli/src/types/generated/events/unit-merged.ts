/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-merged.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitMerged {
  merged_by: string | null;
  merge_commit: string | null;
  pr_number?: number;
  certified: boolean;
  verdict: string | null;
}
