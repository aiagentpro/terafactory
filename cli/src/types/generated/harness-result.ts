/* eslint-disable */
/**
 * Generated from factory/schema/contracts/harness-result.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface HarnessClientResult {
  exit_code: number | null;
  terminal_state: string;
  session_id: string;
  transcript_path?: string;
  final_message?: string;
  failure_kind?: "usage_limit" | "unauthorized";
  agent?: "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
  protocol?: "codex-app-server" | "acp";
  agent_version?: string;
  model?: {
    provider?: string;
    name?: string;
    reasoning_effort?: string;
  };
  model_asked?: {
    name?: string;
    reasoning_effort?: string;
  };
  agent_settings?: "isolated" | "operator" | "repository";
  cost: {
    tokens_in: number;
    tokens_out: number;
    usd: number;
    usd_reported?: boolean;
    /**
     * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
     */
    usd_source?: "reported" | "rate_card";
  };
  duration_ms: number;
  files_written: string[];
}
