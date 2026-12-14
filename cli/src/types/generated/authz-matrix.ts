/* eslint-disable */
/**
 * Generated from factory/schema/contracts/authz-matrix.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * This interface was referenced by `AuthorizationMatrix`'s JSON-Schema
 * via the `definition` "decision".
 */
export type Decision =
  | "yes"
  | "no"
  | "read"
  | "assigned"
  | "relevant"
  | "aggregate"
  | "historical"
  | "summary"
  | "full"
  | "own"
  | "revision"
  | "closed_operator_set"
  | "assigned_recovery"
  | "none"
  | "neutral"
  | "except_change_policy";

export interface AuthorizationMatrix {
  schema_version: 2;
  /**
   * @minItems 1
   */
  capabilities: [
    {
      id: string;
      description?: string;
      /**
       * Keyed by the roles of ADR-078; every role must have an explicit decision (no implicit deny).
       */
      decisions: {
        admin: Decision;
        engineering_lead: Decision;
        delivery_lead: Decision;
        product_owner: Decision;
        engineer: Decision;
        qa: Decision;
        reviewer: Decision;
        auditor: Decision;
        executive: Decision;
        stakeholder: Decision;
      };
    },
    ...{
      id: string;
      description?: string;
      /**
       * Keyed by the roles of ADR-078; every role must have an explicit decision (no implicit deny).
       */
      decisions: {
        admin: Decision;
        engineering_lead: Decision;
        delivery_lead: Decision;
        product_owner: Decision;
        engineer: Decision;
        qa: Decision;
        reviewer: Decision;
        auditor: Decision;
        executive: Decision;
        stakeholder: Decision;
      };
    }[]
  ];
}
