/* eslint-disable */
/**
 * Generated from factory/schema/contracts/tracker-status.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TrackerStatusRecord {
  schema_version: 1;
  unit_id: string;
  run_id: string;
  trace_id: string;
  event_id: string;
  state:
    | "queued"
    | "planned"
    | "building"
    | "verifying"
    | "certified"
    | "releasing"
    | "released"
    | "halted"
    | "superseded";
  station: ("Backlog" | "Planned" | "Building" | "Testing" | "Certified" | "Releasing" | "Released") | null;
  halt: {
    code: string;
  } | null;
  revision: {
    branch: string | null;
    pr_url: string | null;
    commit: string | null;
  };
  certificate_url: string | null;
  terminal_state: ("released" | "halted" | "superseded") | null;
}
