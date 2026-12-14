/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-step-started.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapStepStarted {
  iteration: number;
  purpose: "probe" | "flaky_check" | "canary" | "build_check";
  workspace: string;
  step: "install" | "build" | "test" | "holdout_canary";
  run: string;
}
