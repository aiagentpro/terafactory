/* eslint-disable */
/**
 * Generated from factory/schema/contracts/export.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface ExportSidecar {
  schema_version: 1;
  export_id: string;
  run_id: string;
  unit_id?: string;
  /**
   * The floor's roles, the job titles companies use (ADR-078, PRD §8.4/§9.5).
   */
  audience:
    | "admin"
    | "engineering_lead"
    | "delivery_lead"
    | "product_owner"
    | "engineer"
    | "qa"
    | "reviewer"
    | "auditor"
    | "executive"
    | "stakeholder";
  generated_at: string;
  /**
   * True whenever the audience's role redacted at least one field (§13.4).
   */
  redaction_applied: boolean;
  certificate?: {
    certificate_id: string;
    verdict: "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
    digest: string;
  } | null;
  evidence_digests: {
    gate_id: string;
    evidence_id: string;
    digest: string;
  }[];
  content_hash: string;
}
