/* eslint-disable */
/**
 * Generated from factory/schema/epic-plan.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface TerafactoryEpicPlan {
  epic_plan: {
    epic_id: string;
    trace_id: string;
    generated_at: string;
    schema_version: number;
    /**
     * @minItems 1
     */
    stories: [
      {
        key: string;
        title: string;
        acs: {
          id: string;
          given: string;
          when: string;
          then: string;
          priority: "P0" | "P1" | "P2" | "P3";
          status?: "ready" | "ambiguous" | "blocked";
          test_design?: {
            test_method?: "unit" | "integration" | "e2e" | "manual" | "contract";
            scenario_sketch?: string;
            negative_scenarios?: string[];
            acceptance_signal?: string;
          };
          affected_personas?: string[];
        }[];
        estimate_points: number;
        tags?: string[];
        /**
         * @minItems 1
         */
        predicted_files: [string, ...string[]];
        nfrs?: {
          dimension:
            | "performance"
            | "security"
            | "reliability"
            | "scalability"
            | "accessibility"
            | "observability"
            | "compliance"
            | "maintainability";
          requirement: string;
          acceptance_criteria: string;
          severity?: "must" | "should" | "may";
        }[];
        checklist_refs?: (
          | "security"
          | "performance"
          | "migrations"
          | "dependencies"
          | "errors"
          | "accessibility"
          | "observability"
          | "hard-rules"
        )[];
      },
      ...{
        key: string;
        title: string;
        acs: {
          id: string;
          given: string;
          when: string;
          then: string;
          priority: "P0" | "P1" | "P2" | "P3";
          status?: "ready" | "ambiguous" | "blocked";
          test_design?: {
            test_method?: "unit" | "integration" | "e2e" | "manual" | "contract";
            scenario_sketch?: string;
            negative_scenarios?: string[];
            acceptance_signal?: string;
          };
          affected_personas?: string[];
        }[];
        estimate_points: number;
        tags?: string[];
        /**
         * @minItems 1
         */
        predicted_files: [string, ...string[]];
        nfrs?: {
          dimension:
            | "performance"
            | "security"
            | "reliability"
            | "scalability"
            | "accessibility"
            | "observability"
            | "compliance"
            | "maintainability";
          requirement: string;
          acceptance_criteria: string;
          severity?: "must" | "should" | "may";
        }[];
        checklist_refs?: (
          | "security"
          | "performance"
          | "migrations"
          | "dependencies"
          | "errors"
          | "accessibility"
          | "observability"
          | "hard-rules"
        )[];
      }[]
    ];
    risk_matrix?: {
      story_id: string;
      risks: {
        dimension: "security" | "perf" | "migration" | "destructive_migration" | "breaking" | "external" | "compliance";
        severity: "high" | "medium" | "low";
        rationale: string;
        mitigation?: string;
        required_checklists?: string[];
      }[];
      cross_story_risks?: {
        with: string;
        risk: string;
      }[];
    }[];
    persona_impact_matrix?: {
      story_id: string;
      affects_personas: string[];
      journey_segments_touched?: string[];
      golden_path_affected?: boolean;
    }[];
    migrations_in_epic?: {
      story_id: string;
      tables_touched?: string[];
      additive_only: boolean;
      destructive?: boolean;
      promotion_script_required?: boolean;
      auth_policy_audit_required?: boolean;
    }[];
    dependency_graph: {
      nodes: string[];
      edges: {
        from: string;
        to: string;
        type: "depends_on" | "file_touch_conflict";
        reason?: string;
        files?: string[];
        conflict_type?: "SERIALIZATION" | "RACE" | "DATA_INTEGRITY";
        confidence?: number;
        mitigation_required?: boolean;
      }[];
      topological_order: string[];
      cycles_detected: boolean;
    };
    velocity_projection: {
      historical_basis: string;
      per_story_estimates: {
        story_id: string;
        wall_clock_minutes_p50: number;
        wall_clock_minutes_p90?: number;
        token_cost_p50: number;
        token_cost_p90?: number;
        confidence: "high" | "medium" | "low";
        confidence_basis?: string;
        confidence_basis_detail?: {
          basis_type?: "historical" | "complexity_model" | "first_run";
          similar_story_count?: number;
          filtering_tags?: string[];
          filters_applied?: string;
        };
      }[];
      epic_total: {
        wall_clock_minutes_p50?: number;
        wall_clock_minutes_p90?: number;
        token_cost_p50?: number;
        token_cost_p90?: number;
        halt_probability?: number;
      };
    };
    recommendation: {
      proceed: boolean;
      rationale: string;
      blockers?: string[];
      splits_suggested?: string[];
    };
  };
}
