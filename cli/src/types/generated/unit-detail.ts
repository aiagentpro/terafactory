/* eslint-disable */
/**
 * Generated from factory/schema/contracts/unit-detail.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

/**
 * This interface was referenced by `UnitDetail`'s JSON-Schema
 * via the `definition` "section_status".
 */
export type SectionStatus = "available" | "withheld" | "not_recorded";

export interface UnitDetail {
  schema_version: 1;
  unit_id: string;
  run_id: string;
  source: string | null;
  url?: string;
  unit: UnitSummary;
  merge?: {
    auto: boolean;
    branch: string;
  };
  limit_raise?: {
    key: "max_attempts" | "usd_per_ticket" | "max_runtime_minutes" | "max_tokens_per_run" | "max_cost_usd_per_run";
    label: string;
    unit: "attempts" | "dollars" | "minutes" | "tokens";
    from: number;
    to: number;
    may: boolean;
  };
  sections: {
    spec: {
      status: SectionStatus;
      description?: string;
      inspector_drafting?: boolean;
      criteria?: {
        ac_id: string;
        priority: "must" | "should" | "could";
        check: string;
        check_ref?: string;
        status: "covered" | "not_assessed";
        drafted_by?: "inspector";
        text?: string;
      }[];
      coverage?: number;
      drafted_approval?: {
        approved_by: string | null;
      };
    };
    security?: {
      status: SectionStatus;
      scanners?: {
        gate_id: string;
        tool: string;
        versions?: {
          [k: string]: string;
        };
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        account?: "client" | "platform";
        reason?: string;
        detail?: string;
        fail_at?: "critical" | "high" | "medium" | "low";
        db?: {
          updated_at?: string | null;
          update_failed?: boolean;
          scanned_at?: string;
        };
        introduced: number;
        preexisting: number;
        fixed: number;
        not_run?: {
          tool: string;
          reason: string;
        }[];
        excepted?: {
          fingerprint: string;
          rule: string;
          file: string;
          by: string;
          reason: string;
        }[];
        findings?: {
          tool: string;
          rule: string;
          severity: "critical" | "high" | "medium" | "low";
          file: string;
          line?: number | null;
          message: string;
          fingerprint: string;
          state: "introduced" | "preexisting" | "excepted" | "fixed";
          fixed_in_attempt?: number;
          package?: string;
          version?: string;
          fixed_version?: string;
          licence?: string;
        }[];
      }[];
    };
    inspection: {
      status: SectionStatus;
      station?: string;
      agent?: string;
      result?: "written" | "failed";
      drafted_criteria?: boolean;
      /**
       * FR-VERIFY-03 — the only four valid gate outcomes.
       */
      outcome?: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
      evidence_id?: string;
      criteria?: {
        ac_id: string;
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        reason?: string;
        observed?: string;
      }[];
    };
    gates: {
      status: SectionStatus;
      items?: {
        gate_id: string;
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        evidence_id?: string;
      }[];
    };
    transcript: {
      status: SectionStatus;
      attempts?: {
        attempt_no: number;
        lines: string[];
        truncated?: boolean;
        ran_by?: {
          station?: string;
          agent?: string;
          agent_version?: string;
          model?: string;
          runner?: string;
          image_digest?: string;
          permission_tier?: "low" | "medium" | "high";
        };
        agent_stderr?: string[];
      }[];
      inspector?: {
        station: string;
        lines: string[];
        truncated?: boolean;
      };
    };
    diff: {
      status: SectionStatus;
      base?: string;
      head?: string;
      files?: {
        path: string;
        added: number | null;
        removed: number | null;
      }[];
      patch?: string;
      truncated?: boolean;
    };
    evidence: {
      status: SectionStatus;
      records?: {
        evidence_id: string;
        gate_id: string;
        /**
         * FR-VERIFY-03 — the only four valid gate outcomes.
         */
        outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        content_hash: string;
        finished_at?: string;
      }[];
      certificate_id?: string | null;
    };
    halt_log: {
      status: SectionStatus;
      entries?: {
        halt_id: string;
        failure_mode: string;
        timestamp: string;
      }[];
    };
    plan: {
      status: SectionStatus;
      plans?: {
        station: string;
        role?: "builder" | "inspector";
        attempt_no?: number;
        entries: {
          step: string;
          status: "pending" | "in_progress" | "completed";
        }[];
      }[];
    };
    report: {
      status: SectionStatus;
      report?: {
        unit_id: string;
        verdict: ("CERTIFIED" | "NOT_CERTIFIED" | "FAILED") | null;
        assurance?: string;
        signed: boolean;
        certificate_id: string | null;
        summary?: string;
        criteria: {
          ac_id: string;
          priority: "must" | "should" | "could";
          check: string;
          test?: string;
          status: "proven" | "kept" | "failed" | "not_assessed" | "unproven" | "not_run" | "inconclusive";
          /**
           * FR-VERIFY-03 — the only four valid gate outcomes.
           */
          holdout?: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
          evidence_id?: string;
          text?: string;
          why?: string;
        }[];
        gates: {
          gate_id: string;
          /**
           * FR-VERIFY-03 — the only four valid gate outcomes.
           */
          outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
          evidence_id?: string;
        }[];
        attempts: number;
        duration_ms: number;
        tokens: number;
        usd?: number;
        /**
         * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
         */
        usd_source?: "reported" | "rate_card";
        removals?: {
          file: string;
          criterion: string;
          why: string;
        }[];
        impact?: ChangeImpact;
        equivalence?: {
          layers: {
            layer: "parity" | "scenarios" | "golden" | "tables" | "online";
            /**
             * FR-VERIFY-03 — the only four valid gate outcomes.
             */
            outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
          }[];
          runs: {
            run: string;
            baseline_origin: string;
          }[];
        };
        measurements?: {
          job: string;
          metric: "cpu_s" | "elapsed_s";
          runs: number;
          required_runs: number;
          before: number | null;
          after: number | null;
          /**
           * FR-VERIFY-03 — the only four valid gate outcomes.
           */
          outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
        }[];
        controls?: {
          control_id: string;
          framework: string;
          coverage: "PROVEN" | "NOT_PROVEN" | "NOT_ASSESSED" | "NOT_APPLICABLE";
          scope?: string[];
          gaps: string[];
          sign: {
            rule_id: string;
            role: string;
            by?: string;
            at?: string;
            note?: string;
          }[];
        }[];
        documents?: {
          pack: string;
          document: string;
          title: string;
          version: number;
          by: string;
          summary: string;
          confirmed_by?: string;
          text: string;
        }[];
        left: {
          kind: "halt" | "criterion" | "gate" | "reason" | "control" | "review";
          text: string;
        }[];
        pr_url?: string;
      };
    };
    timeline: {
      status: SectionStatus;
      stages?: {
        total_ms: number;
        agent_ms: number;
        inspector_ms?: number;
        waiting_for_inspector_ms: number;
        checks: {
          gate_id: string;
          ms: number;
          runs: number;
        }[];
        setup?: {
          ms: number;
          reused: number;
        };
        waiting_ms?: number;
        phases?: {
          workspace_ms?: number;
          criteria_ms?: number;
          publish_ms?: number;
          certify_ms?: number;
        };
      };
      attempts?: {
        attempt_no: number;
        station: string;
        agent?: string;
        started_at?: string;
        ended_at?: string;
        terminal_state?: string;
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
        steps: {
          kind:
            | "message"
            | "command"
            | "file_change"
            | "tool_call"
            | "reasoning"
            | "plan"
            | "error"
            | "allowed"
            | "refused";
          text: string;
        }[];
        gates: {
          gate_id: string;
          /**
           * FR-VERIFY-03 — the only four valid gate outcomes.
           */
          outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
          evidence_id?: string;
        }[];
        feedback?: {
          reason: string;
          failed: string[];
          text: string;
        };
        commit?: string;
        diff?: {
          files: {
            path: string;
            added: number | null;
            removed: number | null;
          }[];
          added: number;
          removed: number;
          patch: string;
          truncated?: boolean;
        };
      }[];
      inspector?: {
        station: string;
        agent?: string;
        result: "written" | "failed";
        tests: string[];
        at: string;
        steps: {
          kind:
            | "message"
            | "command"
            | "file_change"
            | "tool_call"
            | "reasoning"
            | "plan"
            | "error"
            | "allowed"
            | "refused";
          text: string;
        }[];
      };
      certifier?: {
        at: string;
        verdict: "CERTIFIED" | "NOT_CERTIFIED" | "FAILED";
        signed: boolean;
        assurance?: string;
        reasons: {
          kind: string;
          gate_id?: string;
          ac_id?: string;
          test?: string;
        }[];
      };
      milestones?: {
        at: string;
        kind: "pr_opened" | "halted" | "merged" | "gate_rerun" | "packages_installed" | "agent_limited";
        text: string;
      }[];
      totals?: {
        attempts: number;
        duration_ms: number;
        tokens_in: number;
        tokens_out: number;
        usd: number;
        usd_reported: boolean;
        /**
         * Where a cost's dollars came from — the agent's own report, or its tokens priced from policy's factory.rate_card.
         */
        usd_source?: "reported" | "rate_card";
      };
    };
    instructions: {
      status: SectionStatus;
      attempts?: {
        role: "builder" | "inspector";
        station: string;
        attempt_no?: number;
        prompt_digest: string;
        verified: "verified" | "mismatch" | "not_recorded";
        workflow_digest?: string;
        parts: {
          kind: "standard_work" | "ticket" | "spec" | "agents_md" | "lessons" | "feedback";
          title: string;
          text: string;
          truncated?: boolean;
        }[];
        context_providers: string[];
        context_unavailable: {
          id: string;
          reason: string;
        }[];
        enforced: {
          permission_tier?: "low" | "medium" | "high";
          agent_settings?: "isolated" | "operator" | "repository";
          allowed_commands?: string[];
          write_scope?: string[];
          tool_calls?: number;
          refused?: number;
          refusals: string[];
        };
      }[];
    };
    memory: {
      status: SectionStatus;
      entries?: {
        entry_heading: string;
        terminal_outcome: "PASS" | "FAIL" | "HALT" | "NOT_RUN";
        ts: string;
      }[];
    };
  };
}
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
 * This interface was referenced by `UnitDetail`'s JSON-Schema
 * via the `definition` "change_impact".
 */
export interface ChangeImpact {
  /**
   * FR-VERIFY-03 — the only four valid gate outcomes.
   */
  outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  evidence_id?: string;
  revision: string;
  changed: {
    id: string;
    kind: string;
    name: string;
    file: string;
  }[];
  jobs: string[];
  transactions: string[];
  programs: string[];
  datasets: string[];
  counts: {
    [k: string]: number;
  };
  risk: {
    level: string;
    score: number;
    reasons: string[];
  };
  incomplete: boolean;
  boundaries: number;
  not_indexed: string[];
  budget: {
    within: boolean;
    breaches: number;
  };
}
