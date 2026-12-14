/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/routing-decided.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadRoutingDecided {
  ticket: string;
  /**
   * Ticket class from labels, size and predicted files (plan output); project-configurable.
   */
  class: string;
  /**
   * @minItems 1
   */
  candidates: [string, ...string[]];
  /**
   * Keyed by candidate as policy writes it; every candidate must have a score.
   */
  scores: {
    [k: string]: {
      pass_rate: number;
      mean_attempts: number;
      cost_per_certified_usd: number;
      recency_days: number;
      score: number;
    };
  };
  choice: "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
  candidate?: string;
  tie_broken_by_policy_order?: boolean;
  exploration?: boolean;
  samples_needed?: {
    [k: string]: number;
  };
  telemetry_window: {
    since: string;
    until: string;
  };
}
