// How a criterion is proven (ADR-070, FR-PLAN-02): by the inspector's
// holdout test (behaviour), the inspector's holdout rule (rule), or a check
// the project already requires (existing check). The two holdout methods are
// gates whose reference is the criterion's own id: the inspector's file named
// by the id is the binding, so nobody names a test.

export const HOLDOUT_TEST_GATE = "holdout.acceptance";
export const HOLDOUT_RULE_GATE = "holdout.rule";

export type ProofMethod = "behaviour" | "rule" | "check";

/** True for the gates whose proof the inspector writes. */
export function isHoldoutGate(gate: string): boolean {
  return gate === HOLDOUT_TEST_GATE || gate === HOLDOUT_RULE_GATE;
}

/** The proof method a criterion's gate names. */
export function proofMethod(gate: string): ProofMethod {
  return gate === HOLDOUT_TEST_GATE ? "behaviour" : gate === HOLDOUT_RULE_GATE ? "rule" : "check";
}
