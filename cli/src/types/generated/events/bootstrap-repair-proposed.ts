/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-repair-proposed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapRepairProposed {
  iteration: number;
  source: "known_tool" | "agent";
  /**
   * @maxItems 200
   */
  ops: string[];
  programs?: string[];
  /**
   * @maxItems 50
   */
  addressing: {
    workspace: string;
    step: "install" | "build" | "test" | "holdout_canary";
    class: "pass" | "tests_failed" | "no_tests" | "environment" | "timeout" | "unfinished" | "skipped";
    signature: string | null;
  }[];
}
