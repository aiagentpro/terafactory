/* eslint-disable */
/**
 * Generated from factory/schema/contracts/certificate-index.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface CertificateIndex {
  schema_version: 1;
  index_id: string;
  generated_at: string;
  filters: {
    ticket?: string;
    commit?: string;
    agent?: string;
    verdict?: "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
  };
  repositories: {
    name: string;
    signing: null | {
      provider: string;
      policy_ref: string;
      policy_digest: string;
      keyring: null | SigningKeyring;
    };
    runs: {
      run_id: string;
      events_jsonl: string;
      head: string | null;
    }[];
    halt_log: {
      file: string;
      text: string;
    }[];
  }[];
  certificates: {
    repository: string;
    path: string;
    ticket: string | null;
    commit: string | null;
    agent: string | null;
    verdict: null | ("CERTIFIED" | "NOT_CERTIFIED" | "FAILED");
    certificate_id: string | null;
    verified: boolean;
    detail: string;
    certificate: null | Certificate;
    provenance: null | SessionProvenanceRecord;
  }[];
  content_hash: string;
}
export interface SigningKeyring {
  schema_version: 1;
  current: string;
  /**
   * @minItems 1
   */
  keys: [
    {
      key_id: string;
      public_key: string;
      valid_from: string;
      valid_until?: string;
      revoked: boolean;
    },
    ...{
      key_id: string;
      public_key: string;
      valid_from: string;
      valid_until?: string;
      revoked: boolean;
    }[]
  ];
}
export interface Certificate {
  schema_version: string;
  certificate_id: string;
  subject: {
    commit: string;
    tree: string;
    base: string;
    repository: string;
  };
  policy: {
    ref: string;
    digest: string;
  };
  checks: {
    required: CheckResult[];
    optional: CheckResult[];
  };
  acceptance_criteria?: {
    ac_id: string;
    check: string;
    check_ref?: string;
    basis?: "test" | "gate" | "kept";
    /**
     * FR-VERIFY-03 — the only four valid gate outcomes.
     */
    outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
    revealed?: true;
  }[];
  producer: {
    tool: "terafactory";
    version: string;
    environment_id: string;
  };
  verifier: {
    identity: string;
    mode: "self_certified" | "independent";
  };
  /**
   * FR-PROV-01 binding — see provenance.schema.yaml.
   */
  provenance?: {
    completeness: "complete" | "partial" | "unknown";
    record_digest: string;
  };
  inspection?: {
    independence: "different_vendor" | "different_session" | "none";
    /**
     * FR-VERIFY-03 — the only four valid gate outcomes.
     */
    holdout_outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
    builder?: SessionIdentity;
    inspector?: SessionIdentity;
  };
  project_checks?: "none_required";
  exceptions?: {
    exception_id: string;
    gate_id: string;
    fix: string;
    /**
     * @minItems 1
     */
    granted_by: [string, ...string[]];
    digest: string;
  }[];
  controls?: {
    control_id: string;
    framework: string;
    coverage: "PROVEN" | "NOT_PROVEN" | "NOT_ASSESSED" | "NOT_APPLICABLE";
    scope?: {
      /**
       * @minItems 1
       */
      paths: [string, ...string[]];
      touched: string[];
    };
    evidence: {
      gate_id: string;
      /**
       * FR-VERIFY-03 — the only four valid gate outcomes.
       */
      outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
      evidence_id?: string;
    }[];
    attestations: {
      rule_id: string;
      role: string;
      attestation_id?: string;
      by?: string;
    }[];
  }[];
  equivalence?: {
    /**
     * @minItems 1
     */
    layers: [
      {
        layer: "parity" | "scenarios" | "golden" | "tables" | "online";
        gate_id: string;
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        evidence_id: string;
      },
      ...{
        layer: "parity" | "scenarios" | "golden" | "tables" | "online";
        gate_id: string;
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        evidence_id: string;
      }[]
    ];
    runs: {
      run: string;
      baseline_origin: string;
    }[];
    rules_applied: {
      rule: string;
      approver: string;
      differences: number;
    }[];
    coverage: {
      measured: boolean;
      unexercised: string[];
    };
  };
  /**
   * @minItems 1
   */
  measurements?: [
    {
      gate_id: string;
      evidence_id: string;
      /**
       * FR-VERIFY-03 — the only four valid gate outcomes.
       */
      outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
      job: string;
      metric: "cpu_s" | "elapsed_s";
      runs: number;
      required_runs: number;
      before: number | null;
      after: number | null;
    },
    ...{
      gate_id: string;
      evidence_id: string;
      /**
       * FR-VERIFY-03 — the only four valid gate outcomes.
       */
      outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
      job: string;
      metric: "cpu_s" | "elapsed_s";
      runs: number;
      required_runs: number;
      before: number | null;
      after: number | null;
    }[]
  ];
  inputs_digest: string;
  timestamps: {
    verified_at: string;
    certified_at: string;
    freshness_until?: string;
  };
  eligibility_ref?: string | null;
  verdict: "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
  /**
   * Merkle root over the content hashes of the evidence the verdict rests on.
   */
  evidence_root?: {
    digest: string;
    signature?: Signature;
  };
  signature?: Signature;
}
/**
 * This interface was referenced by `Certificate`'s JSON-Schema
 * via the `definition` "check_result".
 */
export interface CheckResult {
  gate_id: string;
  /**
   * FR-VERIFY-03 — the only four valid gate outcomes.
   */
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  evidence_id: string;
  evidence_digest: string;
  scope?: "narrow" | "full";
  security?: {
    tool: string;
    versions?: {
      [k: string]: string;
    };
    db_updated_at?: string;
    introduced: number;
    preexisting: number;
    fixed: number;
    excepted?: {
      rule: string;
      file: string;
      by: string;
      reason: string;
    }[];
  };
}
/**
 * This interface was referenced by `Certificate`'s JSON-Schema
 * via the `definition` "session_identity".
 */
export interface SessionIdentity {
  agent: string;
  provider?: string;
  session_id?: string;
}
/**
 * This interface was referenced by `Certificate`'s JSON-Schema
 * via the `definition` "signature".
 */
export interface Signature {
  key_id: string;
  sig: string;
  key_provider?: string;
  rotation?: {
    valid_from: string;
    valid_until?: string;
  };
}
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
