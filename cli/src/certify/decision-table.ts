// Certifier decision table (W2-CERT-006, FR-CERT-01/02, FR-VERIFY-03,
// design.md §9.4 step 4). A pure function of gate outcomes, acceptance
// criteria and policy: the same inputs always produce the same verdict,
// and nothing a producer claims about a verdict is an input.

import type { CertificateVerdict, GateOutcome } from "../types/generated/vocabulary.ts";
import type { CriterionBasis, CriterionDetail } from "../evidence/test-results.ts";
import { isHoldoutGate } from "../loop/proof-methods.ts";

export type NonPassPolicy = "fail" | "not_certified";

export interface DecisionPolicy {
  readonly on_inconclusive: NonPassPolicy;
  readonly on_not_run: NonPassPolicy;
  /** `certify.criteria_proof: independent` (ADR-071 D2): a test the builder named never proves a must criterion. */
  readonly independentProof?: boolean;
}

export interface DecisionCriterion {
  readonly ac_id: string;
  readonly priority: "must" | "should" | "could";
  /** Gate id of the check the criterion maps to, or NOT_ASSESSED. */
  readonly check: string;
  /** The test the criterion names in that gate's results, when it names one. */
  readonly check_ref?: string;
  /** Outcome on this subject: of the named test when the gate recorded per-test results, else of the gate; NOT_RUN when it has no usable record. */
  readonly outcome: GateOutcome;
  readonly basis?: CriterionBasis;
  readonly detail?: CriterionDetail;
}

export interface DecisionInput {
  /** Outcome per required gate — every gate in `certify.required_gates`, NOT_RUN already synthesized where evidence is missing. */
  readonly required: ReadonlyMap<string, GateOutcome>;
  readonly criteria: readonly DecisionCriterion[];
  readonly policy: DecisionPolicy;
  /** `certify.refuse_unsigned` is set and no signer is configured (design.md §9.7). */
  readonly unsignedRefused?: boolean;
  /** The unit maps no acceptance criteria and `certify.criteria_missing` is `fail`. */
  readonly criteriaMissing?: boolean;
  /** `certify.require_independent_inspection` is set and no independent inspection passed. */
  readonly inspectionRequired?: boolean;
  /** Independence was claimed beyond what the evidence recomputes: fail closed. */
  readonly inspectionClaimContradicted?: boolean;
  /** The attempt ran on another model or reasoning effort than policy asked for (factory.models). */
  readonly modelNotAsAsked?: { readonly asked: string; readonly ran: string };
  /** Pack controls whose checks or sign-offs do not prove them on this subject: never CERTIFIED. */
  readonly controlsNotProven?: readonly string[];
}

export type DecisionReason =
  | { readonly kind: "control_not_proven"; readonly control_id: string }
  | { readonly kind: "no_required_gates" }
  | { readonly kind: "unsigned_refused" }
  | { readonly kind: "gate_fail"; readonly gate_id: string }
  | { readonly kind: "gate_inconclusive"; readonly gate_id: string }
  | { readonly kind: "gate_not_run"; readonly gate_id: string }
  | { readonly kind: "criteria_missing" }
  | { readonly kind: "inspection_not_independent" }
  | { readonly kind: "inspection_claim_contradicted" }
  | { readonly kind: "model_not_as_asked"; readonly asked: string; readonly ran: string }
  | { readonly kind: "criterion_not_assessed"; readonly ac_id: string }
  | { readonly kind: "criterion_test_not_found"; readonly ac_id: string; readonly gate_id: string; readonly test: string }
  | { readonly kind: "criterion_no_test_report"; readonly ac_id: string; readonly gate_id: string; readonly test: string }
  | { readonly kind: "criterion_not_independent"; readonly ac_id: string; readonly gate_id: string; readonly test: string }
  | { readonly kind: "criterion_passes_on_base"; readonly ac_id: string; readonly gate_id: string }
  | { readonly kind: "criterion_check_fail"; readonly ac_id: string; readonly gate_id: string }
  | { readonly kind: "criterion_check_inconclusive"; readonly ac_id: string; readonly gate_id: string }
  | { readonly kind: "criterion_check_not_run"; readonly ac_id: string; readonly gate_id: string };

export interface Decision {
  readonly verdict: CertificateVerdict;
  /** Every reason the verdict is not CERTIFIED, sorted; empty iff CERTIFIED. */
  readonly reasons: readonly DecisionReason[];
}

const NOT_ASSESSED = "NOT_ASSESSED";

/**
 * design.md §9.4 decision table. Any FAIL on a required gate, or on the
 * check a must-priority criterion maps to, is FAILED. INCONCLUSIVE and
 * NOT_RUN take the verdict their policy names (`fail` → FAILED,
 * `not_certified` → NOT_CERTIFIED). A must-priority criterion mapped to
 * no check is NOT_CERTIFIED (FR-PLAN-02). A policy with no required gates
 * certifies nothing: CERTIFIED must mean some declared check held. A
 * criterion whose named test is missing from its gate's results is FAILED;
 * a unit with no criteria, under `criteria_missing: fail`, is NOT_CERTIFIED,
 * as is a criterion whose named test its gate cannot report on. A
 * policy that refuses unsigned certificates, with no signer configured, is
 * NOT_CERTIFIED. A unit that lacks the independent inspection policy
 * requires, or claims more independence than its evidence shows, is
 * NOT_CERTIFIED. A change built on another model or reasoning
 * effort than policy asked for is NOT_CERTIFIED. Under
 * `criteria_proof: independent`, a must criterion proven only by a test the
 * builder named is NOT_CERTIFIED; a holdout proof that already passed on the
 * base is INCONCLUSIVE, weighed by `on_inconclusive` (ADR-071).
 */
export function decide(input: DecisionInput): Decision {
  const reasons: DecisionReason[] = [];
  let failed = false;
  const effect = (outcome: GateOutcome): "failed" | "not_certified" | "pass" => {
    if (outcome === "PASS") return "pass";
    if (outcome === "FAIL") return "failed";
    const policy = outcome === "INCONCLUSIVE" ? input.policy.on_inconclusive : input.policy.on_not_run;
    return policy === "fail" ? "failed" : "not_certified";
  };

  if (input.required.size === 0) reasons.push({ kind: "no_required_gates" });
  if (input.unsignedRefused) reasons.push({ kind: "unsigned_refused" });
  if (input.criteriaMissing) reasons.push({ kind: "criteria_missing" });
  if (input.inspectionRequired) reasons.push({ kind: "inspection_not_independent" });
  if (input.inspectionClaimContradicted) reasons.push({ kind: "inspection_claim_contradicted" });
  if (input.modelNotAsAsked) reasons.push({ kind: "model_not_as_asked", ...input.modelNotAsAsked });
  for (const control_id of input.controlsNotProven ?? []) reasons.push({ kind: "control_not_proven", control_id });
  for (const [gate_id, outcome] of input.required) {
    const e = effect(outcome);
    if (e === "pass") continue;
    failed ||= e === "failed";
    reasons.push({ kind: outcome === "FAIL" ? "gate_fail" : outcome === "INCONCLUSIVE" ? "gate_inconclusive" : "gate_not_run", gate_id });
  }
  for (const ac of input.criteria) {
    if (ac.priority !== "must") continue;
    if (ac.check === NOT_ASSESSED) {
      reasons.push({ kind: "criterion_not_assessed", ac_id: ac.ac_id });
      continue;
    }
    // Under independent proof, a test the builder named shows only that its own test passed (ADR-071 D2).
    if (input.policy.independentProof && ac.check_ref !== undefined && !isHoldoutGate(ac.check)) {
      reasons.push({ kind: "criterion_not_independent", ac_id: ac.ac_id, gate_id: ac.check, test: ac.check_ref });
      continue;
    }
    // The named test could not be looked for: not assessed, whatever the INCONCLUSIVE policy (a project setting, not a failed change).
    if (ac.detail === "no_test_report" && ac.check_ref !== undefined) {
      reasons.push({ kind: "criterion_no_test_report", ac_id: ac.ac_id, gate_id: ac.check, test: ac.check_ref });
      continue;
    }
    const e = effect(ac.outcome);
    if (e === "pass") continue;
    failed ||= e === "failed";
    if (ac.detail === "test_not_found" && ac.check_ref !== undefined) {
      reasons.push({ kind: "criterion_test_not_found", ac_id: ac.ac_id, gate_id: ac.check, test: ac.check_ref });
      continue;
    }
    // The inspector's proof already held on the base: INCONCLUSIVE, weighed by on_inconclusive like any other (ADR-071 D1).
    if (ac.detail === "passes_on_base") {
      reasons.push({ kind: "criterion_passes_on_base", ac_id: ac.ac_id, gate_id: ac.check });
      continue;
    }
    const kind = ac.outcome === "FAIL" ? "criterion_check_fail" : ac.outcome === "INCONCLUSIVE" ? "criterion_check_inconclusive" : "criterion_check_not_run";
    reasons.push({ kind, ac_id: ac.ac_id, gate_id: ac.check });
  }

  reasons.sort((a, b) => (reasonKey(a) < reasonKey(b) ? -1 : reasonKey(a) > reasonKey(b) ? 1 : 0));
  const verdict: CertificateVerdict = failed ? "FAILED" : reasons.length > 0 ? "NOT_CERTIFIED" : "CERTIFIED";
  return { verdict, reasons };
}

function reasonKey(r: DecisionReason): string {
  return `${r.kind}\u0000${"gate_id" in r ? r.gate_id : ""}\u0000${"ac_id" in r ? r.ac_id : ""}\u0000${"control_id" in r ? r.control_id : ""}`;
}
