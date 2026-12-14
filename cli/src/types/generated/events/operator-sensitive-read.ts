/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/operator-sensitive-read.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadOperatorSensitiveRead {
  view: string;
  field_class: "transcript" | "evidence_full" | "policy" | "source" | "code";
  roles: (
    | (
        | "admin"
        | "engineering_lead"
        | "delivery_lead"
        | "product_owner"
        | "engineer"
        | "qa"
        | "reviewer"
        | "auditor"
        | "executive"
        | "stakeholder"
      )
    | ("requester" | "operator" | "qa_validation" | "manager")
  )[];
  target?: string | null;
}
