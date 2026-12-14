/* eslint-disable */
/**
 * Generated from factory/schema/contracts/factory-state.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface FactoryState {
  /**
   * Keyed by run_id.
   */
  runs: {
    [k: string]: RunSummary;
  };
  /**
   * Keyed by unit_id.
   */
  units: {
    [k: string]: UnitSummary;
  };
  /**
   * Ordered ready units, from the unit graph and conflict edges (§11.3).
   */
  frontier: string[];
  /**
   * Keyed by station.
   */
  wip: {
    [k: string]: {
      active: number;
      limit: number | null;
    };
  };
  throughput: {
    certified_per_day: number;
    released_per_day: number;
    cost_per_certified_change_usd: number;
    /**
     * Certified changes on record, all time; the anchor for the day's count.
     */
    certified_total?: number;
    /**
     * The seven 24-hour windows before the projection clock, oldest first.
     */
    daily?: {
      ends_at: string;
      certified: number;
      released: number;
      held: number;
      /**
       * Agent cost of the attempts that finished in the window.
       */
      usd: number;
    }[];
    /**
     * The 7 days before the projection clock and the 7 before those.
     */
    weekly?: {
      current: Week;
      previous: Week;
    };
  };
  projection: {
    last_event_id: string | null;
    age_ms: number;
  };
  /**
   * How much the line needed people, for the floor header (design.md §13.7).
   */
  autonomy?: {
    last_operator_action_at: string | null;
    operator_actions_today: number;
    certified_today: number;
    /**
     * Units certified in the window with no operator_action on the unit.
     */
    certified_unattended_today: number;
    /**
     * Units whose latest certify decision in the window was not CERTIFIED (held at the policy gate).
     */
    held_today: number;
  };
  /**
   * Keyed by agent id, every agent that has worked the line in any station (the harness actor on attempt.finished, or the agent on inspection.finished).
   */
  agents?: {
    [k: string]: {
      units_working: number;
      certified: number;
      /**
       * Inspections this agent finished on other agents' work.
       */
      inspected: number;
      /**
       * Certified units that needed exactly one attempt.
       */
      first_pass_certified: number;
      cost_per_certified_change_usd: number;
    };
  };
  /**
   * Newest certify.decided outcomes first, for the signed-history strip.
   */
  recent_certificates?: {
    unit_id: string;
    run_id: string;
    verdict: "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
    self_certified: boolean;
    certificate_id: string | null;
    agent: string | null;
    event_id: string;
    ts: string;
  }[];
  /**
   * Whether a person stopped the whole line, from the latest line-level operator_action (stop_line, or recover with target line).
   */
  line?: {
    stopped: boolean;
    by: string | null;
    at: string | null;
  };
  /**
   * Units queued to merge, in rank order.
   */
  merge_queue?: {
    unit_id: string;
    rank: number;
    state: "queued" | "rebased";
  }[];
}
/**
 * This interface was referenced by `FactoryState`'s JSON-Schema
 * via the `definition` "run_summary".
 */
export interface RunSummary {
  source: string;
  status: "in_progress" | "terminal";
  policy_digest: string | null;
  budget: {
    tokens_used?: number;
    usd_used?: number;
    wall_clock_seconds?: number;
  };
  started_at: string;
  ended_at?: string | null;
  /**
   * The ticket, brief or spec title at intake, redacted.
   */
  title?: string | null;
  /**
   * The ticket's link in its tracker, as the tracker reported it (intake.received, intake.relationship_changed); absent for briefs, specs and trackers without links.
   */
  url?: string;
  /**
   * Who asked for the work, as the tracker or floor named them (intake.received, intake.relationship_changed).
   */
  requester?: string | null;
  /**
   * People assigned besides terafactory's own account.
   */
  assignees?: string[];
  /**
   * Keys of the tickets the tracker says block this one, as last delivered.
   */
  blocked_by?: string[];
}
/**
 * This interface was referenced by `FactoryState`'s JSON-Schema
 * via the `definition` "unit_summary".
 */
export interface UnitSummary {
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
   * Display name for a unit_state on the floor (docs/design.md §7.3, §13.6).
   */
  station: "Backlog" | "Planned" | "Building" | "Testing" | "Certified" | "Releasing" | "Released";
  /**
   * The unit's first event.
   */
  created_at?: string;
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
  /**
   * The latest unit.halted payload while the unit is halted, for the andon lane.
   */
  halt?: {
    halt_code: string;
    gate: string | null;
    loop_count: number;
    recovery_actions: ("resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision")[];
    at?: string;
    question?: Question;
    limit?: string;
    first_change?: true;
    merge_here?: true;
    checks_unrun?: true;
    documents_pending?: true;
  };
  /**
   * The harness actor id of the unit's latest attempt.
   */
  agent?: string;
  waiting?: {
    reason: "queued" | "blocker" | "fix" | "slot" | "overlap";
    position?: number;
    ahead?: string[];
    on?: string[];
    paths?: string[];
  };
  routing?: {
    agent: string;
    class: string;
    reason: string;
  };
  inspector?: {
    station: string;
    agent?: string;
    result: "written" | "failed";
  };
  /**
   * Recorded blockers on this floor that are not certified or released yet.
   */
  blocked_by?: string[];
  current_attempt?: number;
  awaiting_start?: boolean;
  certifying_signed?: boolean;
  criteria_drafted_by?: string;
  activity?: {
    kind: "message" | "command" | "file_change" | "tool_call";
    text: string;
    at: string;
  };
  plan_progress?: {
    done: number;
    total: number;
  };
  agent_output?: string[];
  attempts?: {
    attempt_no: number;
    terminal_state: string;
    ended_at?: string;
    duration_ms?: number;
    cost?: {
      tokens_in?: number;
      tokens_out?: number;
      usd?: number;
      usd_reported?: boolean;
      /**
       * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
       */
      usd_source?: "reported" | "rate_card";
    };
    /**
     * Keyed by gate_id; the attempt's latest result per gate.
     */
    gates?: {
      [k: string]: {
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        evidence_id?: string;
      };
    };
  }[];
  revision?: {
    commit?: string;
    tree?: string;
    base?: string;
  };
  cost?: {
    tokens_in?: number;
    tokens_out?: number;
    usd?: number;
  };
  /**
   * Keyed by gate_id.
   */
  gates?: {
    [k: string]: {
      /**
       * FR-VERIFY-03 — the only four valid gate outcomes.
       */
      outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
      evidence_id?: string;
    };
  };
  certificate_id?: string | null;
  held_reasons?: (
    | "control_not_proven"
    | "no_required_gates"
    | "unsigned_refused"
    | "gate_fail"
    | "gate_inconclusive"
    | "gate_not_run"
    | "criteria_missing"
    | "inspection_not_independent"
    | "inspection_claim_contradicted"
    | "criterion_not_assessed"
    | "criterion_test_not_found"
    | "criterion_no_test_report"
    | "criterion_not_independent"
    | "criterion_passes_on_base"
    | "criterion_check_fail"
    | "criterion_check_inconclusive"
    | "criterion_check_not_run"
  )[];
  signed?: boolean;
  awaiting_approval?: {
    /**
     * @minItems 1
     */
    roles: [string, ...string[]];
    since?: string;
  };
  merged?: {
    by: string | null;
    certified: boolean;
    factory: boolean;
    pr_number?: number;
    at: string;
  };
  pr?: {
    url?: string;
    number?: number;
  } | null;
  worktree?: string;
}
export interface Question {
  category:
    | "requirement_unclear"
    | "requirements_conflict"
    | "decision_needed"
    | "information_missing"
    | "access_needed";
  /**
   * @minItems 1
   */
  questions: [string, ...string[]];
  /**
   * @minItems 1
   */
  looked_at: [string, ...string[]];
}
/**
 * This interface was referenced by `FactoryState`'s JSON-Schema
 * via the `definition` "week".
 */
export interface Week {
  certified: number;
  /**
   * Mean agent cost of the changes certified in the week; null when none were.
   */
  cost_per_certified_change_usd: number | null;
}
