/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-finished.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapFinished {
  state: "finished" | "failed";
  outcome?: "green" | "green_with_baseline" | "static_proven" | "needs_input" | "unconverged" | "empty";
  duration_ms: number;
  write: boolean;
  persisted?: {
    committed: boolean;
    holdout_runners: string[];
  };
  not_written?: string;
  raised: {
    id: string;
    ticket?: string;
  }[];
  findings_open: number;
  baseline?: {
    tests_ran: boolean;
    total: number;
    failing: number;
    flaky: number;
    partial?: boolean;
  };
  first_pass?: boolean;
  repairs?: number;
  ci?: {
    state: "read" | "unavailable";
    commit?: string;
    passing?: number;
    failing?: number;
    failing_names?: string[];
    reason?: string;
  };
  failure_mode?: string;
  cost_usd?: number;
  detail?: string;
}
