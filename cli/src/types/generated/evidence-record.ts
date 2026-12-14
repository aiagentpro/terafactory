/* eslint-disable */
/**
 * Generated from factory/schema/contracts/evidence-record.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface EvidenceRecord {
  schema_version: 1;
  evidence_id: string;
  trace_id?: string;
  run_id: string;
  unit_id: string;
  attempt_no?: number | null;
  gate_id: string;
  station?: string;
  required: boolean;
  scope?: "narrow" | "full";
  /**
   * FR-VERIFY-03 — the only four valid gate outcomes.
   */
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  subject: {
    commit: string;
    tree: string;
    base?: string;
    repository?: string;
  };
  producer: {
    command: string;
    tool: {
      name: string;
      version: string;
    };
    environment_id: string;
    policy_digest: string;
  };
  inputs: {
    path_or_uri: string;
    digest: string;
  }[];
  started_at: string;
  finished_at: string;
  freshness_ttl_s?: number;
  artifacts?: {
    kind: "report" | "log" | "sbom" | "diff" | "table";
    uri: string;
    digest: string;
    media_type?: string;
  }[];
  summary?: {
    [k: string]: unknown;
  };
  content_hash: string;
}
