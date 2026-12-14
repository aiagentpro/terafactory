/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-merged-with-exception.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitMergedWithException {
  merged_by: string | null;
  merge_commit: string | null;
  pr_number?: number;
  /**
   * @minItems 1
   */
  exceptions: [
    {
      exception_id: string;
      gate_id: string;
      fix: string;
      /**
       * @minItems 1
       */
      granted_by: [string, ...string[]];
    },
    ...{
      exception_id: string;
      gate_id: string;
      fix: string;
      /**
       * @minItems 1
       */
      granted_by: [string, ...string[]];
    }[]
  ];
}
