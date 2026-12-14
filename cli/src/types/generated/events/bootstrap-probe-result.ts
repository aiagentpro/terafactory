/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-probe-result.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapProbeResult {
  iteration: number;
  outcome: "green" | "green_with_baseline" | "static_proven" | "needs_input" | "unconverged" | "empty";
  /**
   * @maxItems 200
   */
  reasons: string[];
}
