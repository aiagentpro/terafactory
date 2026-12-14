/* eslint-disable */
/**
 * Generated from factory/schema/contracts/unit-plan.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface UnitPlan {
  schema_version: 1;
  parent: string;
  stack?: {
    name: string;
    source: "declared" | "described" | "code" | "assumed";
  };
  /**
   * @minItems 2
   */
  children: [Child, Child, ...Child[]];
}
/**
 * This interface was referenced by `UnitPlan`'s JSON-Schema
 * via the `definition` "child".
 */
export interface Child {
  ref: string;
  title: string;
  epic?: string;
  description?: string;
  /**
   * @minItems 1
   */
  acceptance_criteria: [AcceptanceCriterion, ...AcceptanceCriterion[]];
  /**
   * @minItems 1
   */
  predicted_files: [string, ...string[]];
  /**
   * @minItems 1
   */
  revises?: [
    {
      ref: string;
      why: string;
    },
    ...{
      ref: string;
      why: string;
    }[]
  ];
  depends_on?: string[];
  risk: {
    level: "low" | "medium" | "high";
    dimensions?: (
      | "security"
      | "perf"
      | "migration"
      | "breaking"
      | "external"
      | "compliance"
      | "destructive_migration"
    )[];
  };
  estimate?: {
    tokens_p50?: number;
    tokens_p90?: number;
    minutes_p50?: number;
    minutes_p90?: number;
  };
}
/**
 * This interface was referenced by `UnitPlan`'s JSON-Schema
 * via the `definition` "acceptance_criterion".
 */
export interface AcceptanceCriterion {
  ac_id: string;
  given: string;
  when: string;
  then: string;
  priority: "must" | "should" | "could";
  check: string;
  drafted_by?: "inspector";
  not_assessed_reason?: "legacy_runtime_unconnected";
  check_ref?: string;
}
