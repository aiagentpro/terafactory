// Server data for the persona views that need more than the floor feed
// (W7-PERSONA-001, PRD §8.4, design.md §13.7): the QA lead's requirement to
// check to evidence traceability with a computed sign-off state, and the
// auditor's chain verification, policy in force at release and timeline of
// typed decisions over settled runs. Both read what the viewer's roles
// already grant; neither offers an action.

import type { Role } from "./roles.ts";
import { join } from "node:path";
import { anyRoleGrants, runVisible, type Subject } from "./authz.ts";
import { runSettled } from "./relationships.ts";
import { spec } from "./unit-detail.ts";
import { verifyEventChain, runEventsPath } from "../audit/event-chain.ts";
import { verifyChain } from "../audit/chain-verifier.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { criterionOutcome, type CriterionDetail } from "../evidence/test-results.ts";
import type { HistoryView } from "./history.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import type { GateOutcome } from "../types/generated/vocabulary.ts";
import { readCertificates } from "./records.ts";
import { controlGaps, notApplicableReason } from "../certify/controls.ts";

export type SignOff = "passed" | "failed" | "unclear" | "waiting" | "uncovered" | "not_recorded";

export interface QaRow {
  readonly unit_id: string;
  readonly ac_id: string;
  readonly priority: "must" | "should" | "could";
  readonly check: string;
  /** The test the criterion names; its result is that test's when the gate recorded per-test results. */
  readonly test?: string;
  readonly result: GateOutcome | null;
  /** Why a named test did not decide it: not found, not run, or a report that could not be read. */
  readonly detail?: CriterionDetail;
  readonly evidence_id?: string;
  /** The criterion was drafted by the inspector, not the ticket: a person reviews it here. */
  readonly drafted_by?: "inspector";
}

export interface QaView {
  readonly units: readonly { readonly unit_id: string; readonly state: string; readonly sign_off: SignOff; readonly rows: readonly QaRow[] }[];
  /** Whether evidence ids were sent (an audited read). */
  readonly evidence: boolean;
}

/**
 * A unit's sign-off state from its must-have criteria, computed, never
 * entered by a person: a failed or unclear check holds it, a missing one
 * waits, a must-have with no check is uncovered.
 */
export function signOff(rows: readonly QaRow[], recorded: boolean): SignOff {
  if (!recorded) return "not_recorded";
  const must = rows.filter((r) => r.priority === "must");
  if (must.some((r) => r.check === "")) return "uncovered";
  if (must.some((r) => r.result === "FAIL")) return "failed";
  if (must.some((r) => r.result === "INCONCLUSIVE")) return "unclear";
  if (must.some((r) => r.result === null || r.result === "NOT_RUN")) return "waiting";
  return "passed";
}

export function qaView(consumerRoot: string, state: FactoryState, roles: readonly Role[], subjectOf: (runId: string) => Subject, audit: (runId: string, unitId: string) => void): QaView {
  let evidence = false;
  const store = new EvidenceStore({ repoRoot: consumerRoot });
  const units = Object.entries(state.units).sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([id, u]) => {
    const subject = subjectOf(u.run_id);
    if (!runVisible(roles, subject)) return [];
    const outcomes = anyRoleGrants("gate_evidence", roles, { ...subject, summary: true });
    const full = anyRoleGrants("gate_evidence", roles, subject);
    const s = spec(join(runtimeDir(consumerRoot), "runs", u.run_id), id);
    const records = s.status === "available" && outcomes ? store.listForUnit(id) : [];
    const rows: QaRow[] = s.status === "available" ? (s.criteria ?? []).map((c) => {
      // Older reports kept the test in the check id after "::"; newer ones carry it as check_ref.
      const [gate = "", legacyRef] = c.status === "covered" ? c.check.split("::") : [""];
      const ref = c.check_ref ?? legacyRef;
      const g = gate ? u.gates?.[gate] : undefined;
      const record = g ? records.find((r) => r.evidence_id === g.evidence_id) : undefined;
      // Evidence kept elsewhere (not in this checkout's store) still has its gate outcome on the floor.
      const judged = record ? criterionOutcome(record, ref) : g ? { outcome: g.outcome, basis: "gate" as const } : null;
      return {
        unit_id: id, ac_id: c.ac_id, priority: c.priority, check: gate, ...(ref ? { test: ref } : {}),
        result: outcomes ? judged?.outcome ?? null : null, ...(outcomes && judged?.detail ? { detail: judged.detail } : {}),
        ...(full && g?.evidence_id ? { evidence_id: g.evidence_id } : {}),
        ...(c.drafted_by ? { drafted_by: c.drafted_by } : {}),
      };
    }) : [];
    if (rows.some((r) => r.evidence_id)) {
      audit(u.run_id, id);
      evidence = true;
    }
    return [{ unit_id: id, state: u.state, sign_off: outcomes ? signOff(rows, s.status === "available") : "not_recorded" as SignOff, rows }];
  });
  return { units, evidence };
}

export interface AuditorView {
  readonly records: { readonly verified: number; readonly total: number; readonly broken: HistoryView["broken"] };
  readonly runs: { readonly verified: number; readonly total: number; readonly broken: readonly string[] };
  readonly halt_log: { readonly status: string; readonly entries: number; readonly breaks: readonly { readonly file: string; readonly detail: string }[] };
  readonly releases: readonly { readonly unit_id: string; readonly run_id: string; readonly released_at: string; readonly policy_digest: string | null; readonly certificate_id: string | null }[];
  readonly decisions: readonly { readonly at: string; readonly run_id: string; readonly unit_id: string | null; readonly type: string; readonly actor: string; readonly text: string }[];
  /** Per pack control and certified revision (FR-REG-02): the evidence or sign-off that proved it, or its gap, and whether the record is signed. */
  readonly controls: readonly AuditedControl[];
  /** Each security finding a person let stand on a certified change, as its certificate seals it. */
  readonly security_exceptions: readonly { readonly unit_id: string; readonly certificate_id: string; readonly gate_id: string; readonly rule: string; readonly file: string; readonly by: string; readonly reason: string }[];
}

export interface AuditedControl {
  readonly control_id: string;
  readonly framework: string;
  readonly coverage: "PROVEN" | "NOT_PROVEN" | "NOT_ASSESSED" | "NOT_APPLICABLE";
  /** Why a scoped control did not apply to this change (ADR-075). */
  readonly not_applicable?: string;
  readonly unit_id: string;
  readonly commit: string;
  readonly certificate_id: string;
  readonly signed: boolean;
  readonly proven_by: readonly string[];
  readonly gaps: readonly string[];
}

/** Decision events an auditor reads in the timeline; lifecycle moves are summarised by these, not listed one by one. */
const DECISIONS: ReadonlySet<string> = new Set(["certify.decided", "unit.halted", "operator_action", "merge.merged", "unit.merged", "run.terminal", "release.rolled_back", "gate.invalidated"]);
/** The timeline shows this many newest decisions; the full log is in the export and `terafactory audit`. */
export const AUDIT_TIMELINE_LIMIT = 200;

function describe(e: EventEnvelope): string {
  const p = e.payload as Record<string, unknown>;
  const u = e.unit_id ?? e.run_id;
  switch (e.type) {
    case "certify.decided": return `${u} ${p.verdict === "CERTIFIED" ? "certified" : "held"}${typeof p.assurance === "string" ? `, ${p.assurance}` : p.self_certified ? ", self-certified" : ""}`;
    case "unit.halted": return `${u} stopped: ${String(p.halt_code)}, recovery ${(p.recovery_actions as string[]).join(" or ")}`;
    case "operator_action": return `${String(p.action).replace(/_/g, " ")} ${String(p.target ?? "")}: ${String(p.outcome)}`.trim();
    case "merge.merged": return `${u} merged at ${String(p.commit).slice(0, 7)}`;
    case "unit.merged": return `${u} merged outside the factory${typeof p.merged_by === "string" ? ` by ${p.merged_by}` : ""}${typeof p.pr_number === "number" ? ` (pull request #${p.pr_number})` : ""}, ${p.certified === true ? "certified" : `not certified (last verdict ${typeof p.verdict === "string" ? p.verdict : "none"})`}`;
    case "run.terminal": return `${e.run_id} ended: ${String(p.terminal_state ?? "")}`.trim();
    case "release.rolled_back": return `${u} rolled back`;
    default: return `${u} ${e.type}`;
  }
}

/** Settled runs only (the auditor's historical grant): what verifies, which policy each release ran under, and the decisions made. */
export function auditorView(consumerRoot: string, state: FactoryState, events: readonly EventEnvelope[], history: HistoryView, roles: readonly Role[], subjectOf: (runId: string) => Subject): AuditorView {
  const ended = Object.keys(state.runs).filter((id) => runSettled(state, id) && runVisible(roles, subjectOf(id))).sort();
  const endedSet = new Set(ended);
  const broken = ended.filter((id) => !verifyEventChain(runEventsPath(consumerRoot, id)).ok);
  const halt = verifyChain(consumerRoot);
  const releases = Object.entries(state.units).filter(([, u]) => endedSet.has(u.run_id) && u.state === "released").map(([id, u]) => {
    const at = [...events].reverse().find((e) => e.unit_id === id && e.type === "unit.state_changed" && (e.payload as { to: string }).to === "released")?.ts ?? "";
    return { unit_id: id, run_id: u.run_id, released_at: at, policy_digest: state.runs[u.run_id]?.policy_digest ?? null, certificate_id: u.certificate_id ?? null };
  }).sort((a, b) => (a.released_at < b.released_at ? 1 : -1));
  const decisions = events.filter((e) => endedSet.has(e.run_id) && DECISIONS.has(e.type))
    .map((e) => ({ at: e.ts, run_id: e.run_id, unit_id: e.unit_id ?? null, type: e.type, actor: e.actor.id, text: describe(e) }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
    .slice(0, AUDIT_TIMELINE_LIMIT);
  const records = history.records.filter((r) => endedSet.has(r.run_id));
  // Each settled unit's sealed controls, newest certificate first; evidence for a control, never a claim of compliance.
  const units = new Map(Object.entries(state.units).filter(([, u]) => endedSet.has(u.run_id) && u.certificate_id).map(([id, u]) => [u.certificate_id!, id]));
  const certified = readCertificates(consumerRoot).valid.filter((c) => units.has(c.certificate.certificate_id))
    .sort((a, b) => (a.certificate.timestamps.certified_at < b.certificate.timestamps.certified_at ? 1 : -1));
  const securityExceptions = certified.flatMap(({ certificate: cert }) => [...cert.checks.required, ...cert.checks.optional]
    .flatMap((check) => (check.security?.excepted ?? []).map((e) => ({ unit_id: units.get(cert.certificate_id)!, certificate_id: cert.certificate_id, gate_id: check.gate_id, ...e }))));
  const controls = certified
    .flatMap(({ certificate: cert }) => (cert.controls ?? []).map((c) => ({
      control_id: c.control_id, framework: c.framework, coverage: c.coverage, unit_id: units.get(cert.certificate_id)!, commit: cert.subject.commit, certificate_id: cert.certificate_id,
      signed: cert.signature !== undefined,
      proven_by: [...c.evidence.filter((e) => e.outcome === "PASS").map((e) => `${e.gate_id}${e.evidence_id ? ` (${e.evidence_id})` : ""}`), ...c.attestations.filter((a) => a.by).map((a) => `${a.rule_id} signed by ${a.by} as ${a.role}`)],
      gaps: controlGaps(c),
      ...(notApplicableReason(c) ? { not_applicable: notApplicableReason(c)! } : {}),
    })));
  return {
    records: { verified: records.filter((r) => r.integrity.status === "verified").length, total: records.length, broken: history.broken.filter((b) => records.some((r) => r.record_id === b.record_id)) },
    runs: { verified: ended.length - broken.length, total: ended.length, broken },
    halt_log: { status: halt.status, entries: halt.entriesChecked, breaks: halt.breaks.map((b) => ({ file: b.file, detail: b.detail })) },
    releases,
    decisions,
    controls,
    security_exceptions: securityExceptions,
  };
}
