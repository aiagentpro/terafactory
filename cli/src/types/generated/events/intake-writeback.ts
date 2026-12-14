/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/intake-writeback.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadIntakeWriteback {
  issue_key: string;
  station: ("Backlog" | "Planned" | "Building" | "Testing" | "Certified" | "Releasing" | "Released") | null;
  reflects_event_id: string;
}
