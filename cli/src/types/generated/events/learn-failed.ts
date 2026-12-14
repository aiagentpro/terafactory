/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/learn-failed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadLearnFailed {
  workflow: string;
  terminal_outcome: "PASS" | "FAIL" | "HALT" | "NOT_RUN";
  failure_mode: "learn.invalid_delta" | "learn.write_failed" | "learn.lesson_rejected";
  detail: string;
}
