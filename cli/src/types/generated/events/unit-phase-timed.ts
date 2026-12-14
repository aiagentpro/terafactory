/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-phase-timed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitPhaseTimed {
  phase: "workspace" | "criteria" | "publish" | "certify";
  duration_ms: number;
}
