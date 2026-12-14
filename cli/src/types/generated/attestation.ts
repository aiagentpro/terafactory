/* eslint-disable */
/**
 * Generated from factory/schema/contracts/attestation.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface InTotoAttestationTerafactoryCertificatePredicate {
  _type: "https://in-toto.io/Statement/v1";
  predicateType: "https://terafactory.dev/certificate/v1";
  /**
   * @minItems 1
   */
  subject: [
    {
      name: string;
      digest: {
        sha1: string;
      };
    },
    ...{
      name: string;
      digest: {
        sha1: string;
      };
    }[]
  ];
  predicate: Certificate;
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
