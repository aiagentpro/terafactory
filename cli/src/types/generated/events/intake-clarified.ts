/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/intake-clarified.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadIntakeClarified {
  ticket: string;
  by: string;
  text: string;
  /**
   * @minItems 1
   */
  questions?: [string, ...string[]];
  via?: "floor" | "tracker";
  comment_id?: string;
}
