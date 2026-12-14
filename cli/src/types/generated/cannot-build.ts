/* eslint-disable */
/**
 * Generated from factory/schema/contracts/cannot-build.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface CannotBuild {
  schema_version: 2;
  category:
    | "requirement_unclear"
    | "requirements_conflict"
    | "decision_needed"
    | "information_missing"
    | "access_needed";
  reason: string;
  /**
   * @minItems 1
   */
  questions: [string, ...string[]];
  /**
   * @minItems 1
   */
  looked_at: [string, ...string[]];
  conflicts_with?: string;
}
