/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-repair-refused.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapRepairRefused {
  iteration: number;
  stage: "repair" | "holdout";
  kind: "invalid" | "refused" | "agent_failed";
  /**
   * @maxItems 200
   */
  problems: string[];
}
