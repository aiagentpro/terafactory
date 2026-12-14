// Why a unit was not certified, in words (FR-CERT-04): one sentence
// per certifier reason kind (decision-table.ts DecisionReason), shared by the
// end-of-run report, the board card and the unit page. No gate or criterion
// names here, so any role that sees the card may read it.

import type { DecisionReason } from "./decision-table.ts";

export type ReasonKind = DecisionReason["kind"];

const WORDS: Readonly<Record<ReasonKind, string>> = {
  control_not_proven: "a control of the policy's packs is not proven: a check it names did not pass, or an attestation it needs is missing",
  no_required_gates: "no check is required to certify; choose the checks in Settings",
  unsigned_refused: "the policy refuses an unsigned certificate; turn on signing in Connections",
  gate_fail: "a required check failed",
  gate_inconclusive: "a required check was inconclusive; if it needs a tool the sandbox lacks, install it under Environment, or stop requiring that check under Settings",
  gate_not_run: "a required check did not run",
  criteria_missing: "the ticket has no acceptance criteria, and the policy certifies only criteria each proven by a check; add them to the ticket",
  inspection_not_independent: "the inspection was not independent of the builder",
  inspection_claim_contradicted: "the evidence does not bear out the claim of independent inspection",
  model_not_as_asked: "the agent ran on another model or reasoning effort than the policy asked for",
  criterion_not_assessed: "an acceptance criterion names no check that proves it",
  criterion_test_not_found: "the test an acceptance criterion names was not found in the test results",
  criterion_no_test_report: "an acceptance criterion names a test, but the tests write no report the factory reads, so that test could not be checked; set the test report in Settings",
  criterion_not_independent: "an acceptance criterion is proven only by a test the builder named, and policy asks for independent proof",
  criterion_passes_on_base: "the inspector's proof of an acceptance criterion already passed before the change, so it shows nothing about it",
  criterion_check_fail: "the check an acceptance criterion names failed",
  criterion_check_inconclusive: "the check an acceptance criterion names was inconclusive",
  criterion_check_not_run: "the check an acceptance criterion names did not run",
};

// The card's few words; the page and the report give the sentence.
const SHORT: Readonly<Record<ReasonKind, string>> = {
  control_not_proven: "a control is not proven",
  no_required_gates: "no check required",
  unsigned_refused: "unsigned",
  gate_fail: "a check failed",
  gate_inconclusive: "a check was inconclusive",
  gate_not_run: "a check did not run",
  criteria_missing: "no acceptance criteria",
  inspection_not_independent: "inspection not independent",
  inspection_claim_contradicted: "inspection claim not borne out",
  model_not_as_asked: "not the model policy asked for",
  criterion_not_assessed: "a criterion names no check",
  criterion_test_not_found: "a criterion's test was not found",
  criterion_no_test_report: "no test report to check a criterion",
  criterion_not_independent: "a criterion has no independent proof",
  criterion_passes_on_base: "a criterion's proof passed before the change",
  criterion_check_fail: "a criterion's check failed",
  criterion_check_inconclusive: "a criterion's check was inconclusive",
  criterion_check_not_run: "a criterion's check did not run",
};

/** The sentence for one reason kind, or with `short` the card's few words; an unknown kind (a newer certifier) is shown as recorded. */
export function reasonWords(kind: string, short = false): string {
  return ((short ? SHORT : WORDS) as Record<string, string>)[kind] ?? kind.replace(/_/g, " ");
}

export const REASON_KINDS = Object.keys(WORDS) as ReasonKind[];
