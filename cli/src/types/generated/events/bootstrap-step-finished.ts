/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-step-finished.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapStepFinished {
  iteration: number;
  purpose: "probe" | "flaky_check" | "canary" | "build_check";
  workspace: string;
  step: "install" | "build" | "test" | "holdout_canary";
  class: "pass" | "tests_failed" | "no_tests" | "environment" | "timeout" | "unfinished" | "skipped";
  exit_code: number | null;
  duration_ms: number;
  signature: string | null;
  tests?: {
    total: number;
    failed: number;
  };
  progress?: {
    done: number;
    unit: "files" | "packages" | "percent";
  };
  tail?: string;
}
