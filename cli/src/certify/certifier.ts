// Certifier evaluation (W2-CERT-006/007, FR-CERT-01/02, design.md §9.4
// steps 2–4). Recomputes a subject's verdict from persisted evidence and
// trusted policy only: records that are defective, bound to another
// subject or policy, expired, or a narrow run are dropped; every required gate left
// without a record is NOT_RUN; the decision table decides. Nothing a
// producer says about a verdict is read.

import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import type { EvidenceDefect, GateOutcome } from "../types/generated/vocabulary.ts";
import type { CertifyConfig } from "../config/config-loader.ts";
import { isExpired } from "../evidence/binding.ts";
import { worstOutcome } from "../evidence/outcome.ts";
import type { EvidenceStore } from "../evidence/store.ts";
import { decide, type Decision, type DecisionCriterion } from "./decision-table.ts";
import { criterionOutcome } from "../evidence/test-results.ts";
import { COMMAND_GATE_PREFIX } from "../config/checks.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import { claimContradicted, determineIndependence, type Independence, type SessionIdentity } from "./label.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE } from "../loop/proof-methods.ts";
import { controlCoverage, type ControlCoverage, type PackControl } from "./controls.ts";
import type { ControlAttestation } from "../types/generated/control-attestation.ts";

export interface CertifySubject {
  readonly commit: string;
  readonly tree: string;
  readonly base: string;
  readonly repository?: string;
}

/** The slice of a resolved TrustedPolicy the evaluation reads. */
export interface EvaluationPolicy {
  readonly ref: string;
  readonly digest: string;
  readonly certify: Pick<CertifyConfig, "required_gates" | "on_inconclusive" | "on_not_run"> & Partial<Pick<CertifyConfig, "require_independent_inspection" | "criteria_proof">>;
}

export interface EvaluateInput {
  readonly store: EvidenceStore;
  readonly subject: CertifySubject;
  readonly policy: EvaluationPolicy;
  /** The unit's acceptance criteria (FR-PLAN-02); omit when the subject has none mapped. */
  readonly criteria?: readonly Pick<AcceptanceCriterion, "ac_id" | "priority" | "check" | "check_ref">[];
  /** The unit maps no acceptance criteria and policy holds such a unit (`certify.criteria_missing: fail`). */
  readonly criteriaMissing?: boolean;
  readonly now: Date;
  /** Policy refuses unsigned certificates and no signer is configured. */
  readonly unsignedRefused?: boolean;
  /** The builder's and inspector's sessions as their provenance records state them, and any independence claimed. */
  readonly inspection?: InspectionInput;
  /** The certified attempt ran on another model or effort than policy asked for, as its provenance record states. */
  readonly modelNotAsAsked?: { readonly asked: string; readonly ran: string };
  /** The controls the policy's packs declare; coverage is computed only when there are any. */
  readonly controls?: readonly PackControl[];
  /** Attestations bound to the subject (ADR-040). */
  readonly attestations?: readonly ControlAttestation[];
  /** Files the change touched from its base, for scoped controls (ADR-075); undefined when unknown, and they apply. */
  readonly changedFiles?: readonly string[];
  /** Required CI gates whose workflow the change's files do not start, so no check run exists for them. */
  readonly notApplicableGates?: readonly string[];
}

export interface InspectionInput {
  readonly builder?: SessionIdentity | null;
  readonly inspector?: SessionIdentity | null;
  readonly claimed?: Independence;
}

export interface GateResult {
  readonly gate_id: string;
  readonly outcome: GateOutcome;
  /** The record the outcome came from; absent when the outcome is a synthesized NOT_RUN. */
  readonly record?: EvidenceRecord;
}

export type DropReason = EvidenceDefect | "subject_mismatch" | "policy_mismatch" | "freshness_expired" | "narrow_scope";

export interface DroppedEvidence {
  readonly path: string;
  readonly reason: DropReason;
  readonly evidence_id?: string;
  readonly gate_id?: string;
}

export interface Evaluation {
  readonly decision: Decision;
  /** Every required gate, in policy order. */
  readonly required: readonly GateResult[];
  /** Gates with a usable record that policy does not require, sorted by gate id. */
  readonly optional: readonly GateResult[];
  readonly criteria: readonly DecisionCriterion[];
  readonly dropped: readonly DroppedEvidence[];
  /** The recomputed inspection, when an inspector ran, its gate has evidence, policy requires one, or one is claimed. */
  readonly inspection?: NonNullable<Certificate["inspection"]>;
  /** Per-control coverage, when the policy's packs declare controls. */
  readonly controls?: readonly ControlCoverage[];
}

/** Recomputes the verdict for `subject` (design.md §9.4 steps 2–4). Deterministic in its inputs. */
export function evaluate(input: EvaluateInput): Evaluation {
  const { usable, dropped } = usableEvidence(input);
  const latest = latestPerGate(usable);
  const outcomeOf = (gate_id: string): GateResult => {
    const record = latest.get(gate_id);
    return record ? { gate_id, outcome: record.outcome, record } : { gate_id, outcome: "NOT_RUN" };
  };

  const requiredIds = [...new Set(input.policy.certify.required_gates)].filter((g) => !(input.notApplicableGates ?? []).includes(g));
  const required = requiredIds.map(outcomeOf);
  const optional = [...latest.keys()].filter((g) => !requiredIds.includes(g)).sort().map(outcomeOf);
  // A criterion that names a test is judged by that test in its gate's recorded results.
  // A check is one check under either of its names: run here as command.<name>, or on CI as the job <name>.
  const recordOf = (check: string): EvidenceRecord | undefined =>
    latest.get(check) ?? latest.get(check.startsWith(COMMAND_GATE_PREFIX) ? check.slice(COMMAND_GATE_PREFIX.length) : `${COMMAND_GATE_PREFIX}${check}`);
  const criteria: DecisionCriterion[] = (input.criteria ?? []).map((ac) => {
    const judged = criterionOutcome(recordOf(ac.check), ac.check_ref);
    return {
      ac_id: ac.ac_id,
      priority: ac.priority,
      check: ac.check,
      ...(ac.check_ref !== undefined ? { check_ref: ac.check_ref } : {}),
      outcome: judged.outcome,
      basis: judged.basis,
      ...(judged.detail ? { detail: judged.detail } : {}),
    };
  });
  const inspection = inspectionOf(input, [latest.get(HOLDOUT_TEST_GATE), latest.get(HOLDOUT_RULE_GATE)].filter((r): r is EvidenceRecord => r !== undefined));
  const inspected = inspection !== undefined && inspection.independence !== "none" && inspection.holdout_outcome === "PASS";
  const controls = input.controls && input.controls.length > 0 ? controlCoverage(input.controls, latest, input.attestations ?? [], input.changedFiles) : undefined;
  const unproven = (controls ?? []).filter((c) => c.coverage === "NOT_PROVEN").map((c) => c.control_id);
  const decision = decide({
    required: new Map(required.map((r) => [r.gate_id, r.outcome])),
    criteria,
    policy: { on_inconclusive: input.policy.certify.on_inconclusive, on_not_run: input.policy.certify.on_not_run, ...(input.policy.certify.criteria_proof === "independent" ? { independentProof: true } : {}) },
    ...(input.unsignedRefused ? { unsignedRefused: true } : {}),
    ...(input.criteriaMissing ? { criteriaMissing: true } : {}),
    ...(input.policy.certify.require_independent_inspection && !inspected ? { inspectionRequired: true } : {}),
    ...(input.inspection?.claimed && claimContradicted(input.inspection.claimed, inspection?.independence ?? "none") ? { inspectionClaimContradicted: true } : {}),
    ...(input.modelNotAsAsked ? { modelNotAsAsked: input.modelNotAsAsked } : {}),
    ...(unproven.length > 0 ? { controlsNotProven: unproven } : {}),
  });
  return { decision, required, optional, criteria, dropped, ...(inspection ? { inspection } : {}), ...(controls ? { controls } : {}) };
}

function usableEvidence(input: EvaluateInput): { usable: EvidenceRecord[]; dropped: DroppedEvidence[] } {
  const usable: EvidenceRecord[] = [];
  const dropped: DroppedEvidence[] = [];
  for (const stored of input.store.listForTree(input.subject.tree)) {
    if (stored.status === "defective") {
      dropped.push({ path: stored.path, reason: stored.defect });
      continue;
    }
    const record = stored.record;
    const reason: DropReason | undefined =
      record.subject.commit !== input.subject.commit || record.subject.tree !== input.subject.tree
        ? "subject_mismatch"
        : record.producer.policy_digest !== input.policy.digest
          ? "policy_mismatch"
          : isExpired(record, input.now)
            ? "freshness_expired"
            // Only the tests covering the change ran: a pass says nothing of the rest of the suite.
            : record.scope === "narrow"
              ? "narrow_scope"
              : undefined;
    if (reason) dropped.push({ path: stored.path, reason, evidence_id: record.evidence_id, gate_id: record.gate_id });
    else usable.push(record);
  }
  return { usable, dropped };
}

// A re-run check leaves several executions; the most recently finished one stands. One cancelled (superseded by a
// newer run) stands only when nothing else ran (ADR-097). A gate answered by several checks (a reusable workflow's
// jobs, "caller / inner") stands at the worst of each check's latest run.
function latestPerGate(records: readonly EvidenceRecord[]): Map<string, EvidenceRecord> {
  const latest = new Map<string, Map<string, EvidenceRecord>>();
  for (const record of records) {
    const byCheck = latest.get(record.gate_id) ?? new Map<string, EvidenceRecord>();
    const check = typeof record.summary?.["check_name"] === "string" ? (record.summary["check_name"] as string) : record.gate_id;
    const current = byCheck.get(check);
    if (!current || compareExecution(record, current) > 0) byCheck.set(check, record);
    latest.set(record.gate_id, byCheck);
  }
  const out = new Map<string, EvidenceRecord>();
  for (const [gate, byCheck] of latest) {
    const runs = [...byCheck.values()];
    const worst = worstOutcome(runs.map((r) => r.outcome));
    out.set(gate, runs.find((r) => r.outcome === worst)!);
  }
  return out;
}

const cancelled = (r: EvidenceRecord): boolean => r.summary?.["conclusion"] === "cancelled";

function compareExecution(a: EvidenceRecord, b: EvidenceRecord): number {
  if (cancelled(a) !== cancelled(b)) return cancelled(a) ? -1 : 1;
  const t = Date.parse(a.finished_at) - Date.parse(b.finished_at);
  if (t !== 0) return t;
  return a.evidence_id < b.evidence_id ? -1 : a.evidence_id > b.evidence_id ? 1 : 0;
}

/**
 * The holdout's outcome as proof of the change: its worst outcome, but a
 * pass in which no criterion was proven on the change (every passing proof
 * a keep, which holds before the change as after) is INCONCLUSIVE, so
 * keeps alone never earn the inspection label of label.ts.
 */
function provedTheChange(holdouts: readonly EvidenceRecord[]): ReturnType<typeof worstOutcome> {
  const worst = worstOutcome(holdouts.map((r) => r.outcome));
  if (worst !== "PASS") return worst;
  const criteria = holdouts.flatMap((r) => ((r.summary?.["criteria"] as { outcome?: string; kept?: boolean }[] | undefined) ?? []));
  return criteria.length === 0 || criteria.some((c) => c.outcome === "PASS" && c.kept !== true) ? "PASS" : "INCONCLUSIVE";
}

/** Independence recomputed from the sessions' records and the holdout evidence; a claim is never an input to it. */
function inspectionOf(input: EvaluateInput, holdouts: readonly EvidenceRecord[]): Evaluation["inspection"] {
  const i = input.inspection;
  const holdout = holdouts[0];
  if (!i?.inspector && !holdout && !input.policy.certify.require_independent_inspection && !i?.claimed) return undefined;
  return {
    independence: determineIndependence({ ...(i ?? {}), ...(holdout ? { holdout } : {}) }),
    holdout_outcome: provedTheChange(holdouts),
    ...(i?.builder ? { builder: i.builder } : {}),
    ...(i?.inspector ? { inspector: i.inspector } : {}),
  };
}

