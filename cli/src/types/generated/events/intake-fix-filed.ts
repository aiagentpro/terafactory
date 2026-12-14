/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/intake-fix-filed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadIntakeFixFiled {
  fix: string;
  gate: string;
  default_branch: string;
  base: string;
  for_unit?: string;
  filed_by: string;
  created: boolean;
}
