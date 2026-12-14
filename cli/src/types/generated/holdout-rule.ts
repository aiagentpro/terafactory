/* eslint-disable */
/**
 * Generated from factory/schema/contracts/holdout-rule.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface HoldoutRule {
  schema_version: 1;
  ac_id: string;
  must_be: "absent" | "present";
  pattern: string;
  ignore_case?: boolean;
  /**
   * @minItems 1
   */
  paths?: [string, ...string[]];
  exclude?: string[];
  keeps?: boolean;
}
