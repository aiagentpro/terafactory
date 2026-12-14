/* eslint-disable */
/**
 * Generated from factory/schema/contracts/events/unit-halted.schema.yaml by scripts/generate-types.mjs.
 * DO NOT EDIT BY HAND — edit the .schema.yaml source and regenerate
 * (`npm run generate:types`).
 */

export interface PayloadUnitHalted {
  halt_code: string;
  gate: string | null;
  loop_count: number;
  /**
   * @minItems 1
   */
  recovery_actions: [
    "resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision",
    ...("resume" | "repair_environment" | "correct_input" | "change_policy" | "supersede_revision")[]
  ];
  question?: Question;
  limit?: string;
  first_change?: true;
  merge_here?: true;
  checks_unrun?: true;
  documents_pending?: true;
  factory_build?: string;
}
/**
 * This interface was referenced by `PayloadUnitHalted`'s JSON-Schema
 * via the `definition` "question".
 */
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
