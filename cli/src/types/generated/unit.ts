/* eslint-disable */
/**
 * Generated from factory/schema/contracts/unit.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * One unit of work: a story, a spec unit, or a revision under verification. Projected from events (docs/design.md §8.4); this schema is the shape of that projection, not a mutable record.
 *
 */
export interface Unit {
  schema_version: 1;
  /**
   * Stable identifier — from plan (`<epic>-<n>`) or the tracker key.
   */
  unit_id: string;
  run_id: string;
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
  /**
   * Station the unit was in when it HALTed. Set only when state is halted.
   */
  halted_from?:
    | "queued"
    | "planned"
    | "building"
    | "verifying"
    | "certified"
    | "releasing"
    | "released"
    | "halted"
    | "superseded";
  blocked_by?: string[];
  attempts?: AttemptSummary[];
  revision?: null | Revision;
  predicted_files?: string[];
  depends_on?: string[];
  cost?: CostLedger;
  gates?: {
    [k: string]: GateRef;
  };
  certificate_id?: string | null;
  pr?: null | {
    url: string;
    number: number;
  };
  worktree_path?: string | null;
  created_at: string;
  updated_at?: string;
}
/**
 * This interface was referenced by `Unit`'s JSON-Schema
 * via the `definition` "attempt_summary".
 */
export interface AttemptSummary {
  attempt_no: number;
  status: "running" | "finished" | "timed_out" | "stopped";
  exit_code?: number | null;
  started_at?: string;
  finished_at?: string | null;
}
/**
 * This interface was referenced by `Unit`'s JSON-Schema
 * via the `definition` "revision".
 */
export interface Revision {
  commit: string;
  tree: string;
  base?: string;
}
/**
 * This interface was referenced by `Unit`'s JSON-Schema
 * via the `definition` "cost_ledger".
 */
export interface CostLedger {
  tokens_in?: number;
  tokens_out?: number;
  usd?: number;
}
/**
 * This interface was referenced by `Unit`'s JSON-Schema
 * via the `definition` "gate_ref".
 */
export interface GateRef {
  /**
   * FR-VERIFY-03 — the only four valid gate outcomes.
   */
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  evidence_id?: string | null;
}
