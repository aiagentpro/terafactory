/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/attempt-finished.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadAttemptFinished {
  exit_code: number | null;
  terminal_state: string;
  cost?: {
    tokens_in?: number;
    tokens_out?: number;
    usd?: number;
    usd_reported?: boolean;
    /**
     * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
     */
    usd_source?: "reported" | "rate_card";
  };
  duration_ms?: number;
  files_written?: string[];
}
