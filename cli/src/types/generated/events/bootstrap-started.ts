/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/bootstrap-started.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadBootstrapStarted {
  base_revision: string;
  workspaces: number;
  derived_by: "seed" | "start";
  execution: "container" | "host";
  repair: boolean;
  max_iterations: number;
  max_wall_minutes: number;
  test_smoke_minutes?: number;
  test_soft_cut_minutes?: number;
  remembered?: "recipe" | "packages";
}
