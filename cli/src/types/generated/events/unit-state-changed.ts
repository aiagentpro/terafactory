/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-state-changed.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitStateChanged {
  from:
    | "queued"
    | "planned"
    | "building"
    | "verifying"
    | "certified"
    | "releasing"
    | "released"
    | "halted"
    | "superseded";
  to:
    | "queued"
    | "planned"
    | "building"
    | "verifying"
    | "certified"
    | "releasing"
    | "released"
    | "halted"
    | "superseded";
  /**
   * Display name for a unit_state on the floor (docs/design.md §7.3, §13.6).
   */
  station?: "Backlog" | "Planned" | "Building" | "Testing" | "Certified" | "Releasing" | "Released";
}
