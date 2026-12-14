/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/learn-delta-written.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadLearnDeltaWritten {
  workflow: string;
  terminal_outcome: "PASS" | "FAIL" | "HALT" | "NOT_RUN";
  entry_heading: string;
}
