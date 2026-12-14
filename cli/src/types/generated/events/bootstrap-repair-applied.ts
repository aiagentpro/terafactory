/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-repair-applied.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapRepairApplied {
  iteration: number;
  stage: "repair" | "holdout";
  source: "known_tool" | "agent";
  /**
   * @maxItems 200
   */
  ops: string[];
}
