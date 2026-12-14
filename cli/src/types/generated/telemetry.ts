/* eslint-disable */
/**
 * Generated from factory/schema/contracts/telemetry.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface AggregateTelemetryExport {
  schema_version: 1;
  window: {
    since: string;
    until: string;
  };
  statistics: {
    ticket_class: string;
    agent: "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
    sample_size: number;
    pass_rate: number;
    mean_attempts: number;
    cost_per_certified_usd: number | null;
  }[];
}
