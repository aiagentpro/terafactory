/* eslint-disable */
/**
 * Generated from factory/schema/contracts/provenance.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface SessionProvenanceRecord {
  schema_version: 1;
  provenance_id: string;
  unit_id: string;
  attempt_no: number;
  run_id: string;
  trace_id: string;
  station?: string;
  session_id?: string;
  /**
   * complete = ran through the loop; partial/unknown = capture.ts reconstructed this from a PR not made through the loop.
   */
  completeness: "complete" | "partial" | "unknown";
  agent?: {
    id?: "codex" | "claude-code" | "cline" | "opencode" | "kimi-code" | "dsh";
    version?: string;
    protocol?: "codex-app-server" | "acp";
  };
  model?: {
    provider?: string;
    name?: string;
    reasoning_effort?: string;
  };
  model_asked?: {
    name?: string;
    reasoning_effort?: string;
  };
  runner?: {
    kind?: "local" | "docker" | "github-actions" | "kubernetes" | "fargate";
    isolation?: "none" | "container" | "gvisor" | "vm";
    image_digest?: string;
    environment_id?: string;
  };
  inputs?: {
    prompt_digest?: string;
    workflow_digest?: string;
    policy_digest?: string;
    agent_settings?: "isolated" | "operator" | "repository";
    permission_tier?: "low" | "medium" | "high";
    allowed_commands?: string[];
    write_scope?: string[];
    ticket_class?: string;
    lessons?: string[];
    context_providers?: {
      id: string;
      version?: string;
    }[];
  };
  execution: {
    transcript_digest?: string;
    tool_calls?: {
      count: number;
      by_kind?: {
        [k: string]: number;
      };
      blocked_by_policy: number;
    };
    files_written: string[];
    commits: {
      sha: string;
      message_digest: string;
    }[];
    cost?: {
      tokens_in: number;
      tokens_out: number;
      usd: number;
      /**
       * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
       */
      usd_source?: "reported" | "rate_card";
      duration_ms: number;
    };
  };
  interventions?: {
    actor: {
      kind: "system" | "operator" | "harness" | "pack" | "adapter";
      id: string;
    };
    action: string;
    ts: string;
  }[];
  signature?: {
    key_id: string;
    sig: string;
  };
}
