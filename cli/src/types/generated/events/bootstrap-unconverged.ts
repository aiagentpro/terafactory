/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-unconverged.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapUnconverged {
  outcome: "green" | "green_with_baseline" | "static_proven" | "needs_input" | "unconverged" | "empty";
  iterations: number;
  failure_mode?: string;
  detail?: string;
  /**
   * @maxItems 200
   */
  reasons: string[];
  /**
   * @maxItems 50
   */
  blockers: {
    name: string;
    why: string;
  }[];
}
