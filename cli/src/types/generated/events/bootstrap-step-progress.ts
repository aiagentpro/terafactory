/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-step-progress.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapStepProgress {
  iteration: number;
  purpose: "probe" | "flaky_check" | "canary" | "build_check";
  workspace: string;
  step: "test";
  done: number;
  unit: "files" | "packages" | "percent";
  elapsed_ms: number;
}
