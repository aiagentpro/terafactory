/* eslint-disable */
/**
 * Generated from factory/schema/contracts/scheduler-state.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface SchedulerState {
  schema_version: 1;
  run_id: string;
  /**
   * Current in-flight count per key, checked against factory.wip_limits before admission.
   */
  wip_counts: {
    per_station: {
      [k: string]: number;
    };
    per_harness: {
      [k: string]: number;
    };
  };
  /**
   * Units in `planned` with every dependency satisfied and no unresolved conflict edge, ordered by topological rank, then risk, then age (§11.3 step 2).
   *
   */
  frontier: {
    unit_id: string;
    rank: number;
    risk?: "low" | "medium" | "high";
  }[];
  /**
   * Observed-write overlap between in-flight units (FR-EXEC-04, worktree.conflict_detected).
   */
  conflict_edges: {
    blocking_unit_id: string;
    blocked_unit_id: string;
    /**
     * @minItems 1
     */
    files: [string, ...string[]];
  }[];
  updated_at: string;
}
