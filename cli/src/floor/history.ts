// Signed history for one viewer (W6-FLOOR-013, design.md §13.7 Signed
// record, FR-FLOOR-02, FR-CERT-01..05, FR-PROV-01). A record is a chained
// certify.decided event and the certificate it names. Integrity is checked,
// never assumed: the run's hash chain must verify, and the certificate file
// must be present, valid and byte-identical to what the decision recorded,
// and the evidence it names must still be the evidence it sealed.
// Fields not recorded yet (most of FR-PROV-01 until ) say so.

import type { Role } from "./roles.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { evidenceRootOf, type VerifyResult } from "../certify/sign.ts";
import { checkLocalEvidence, type EvidenceCheck } from "../certify/evidence-check.ts";
import { tamperCheck, type TamperCheck } from "./tamper.ts";
import { canonicalJson } from "../runtime/canonical-json.ts";
import { toInTotoStatement } from "../certify/certificate.ts";
import { assuranceLabel, verifierLabel } from "../certify/label.ts";
import { verifyEventChain, runEventsPath } from "../audit/event-chain.ts";
import { anyRoleGrants, type Subject } from "./authz.ts";
import { readCertificates, type StoredCertificate } from "./records.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import type { CertificateVerdict } from "../types/generated/vocabulary.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import { latestProvenance, provenanceByDigest } from "../provenance/record.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";

/** A certified decision whose certificate is not on disk yet is being written; after this long it is missing, not sealing. */
export const SEALING_WINDOW_MS = 120_000;

/** `first_change`: a project's first change, which nothing could certify because no check existed yet; a person merged it (ADR-110). */
export type RecordState = "certified" | "held" | "sealing" | "first_change";
export type Integrity = { readonly status: "verified" } | { readonly status: "broken"; readonly reason: string } | { readonly status: "pending" };

export interface HistoryRecord {
  readonly record_id: string;
  readonly certificate_id: string | null;
  readonly run_id: string;
  readonly unit_id: string;
  readonly state: RecordState;
  readonly verdict: CertificateVerdict;
  readonly self_certified: boolean;
  /** Who checked the work, in label.ts wording (assuranceLabel; FR-CERT-04). */
  readonly assurance: string;
  readonly agent: string | null;
  readonly revision: string | null;
  readonly digest: string | null;
  readonly decided_at: string;
  readonly integrity: Integrity;
  /** `full` shows provenance and evidence per their own rows; `summary` shows the verdict and identity of the change only. */
  readonly level: "full" | "summary";
  /** Who merged a first change, from unit.merged; absent while it waits for its merge (ADR-110). */
  readonly merged_by?: string | null;
}

export interface HistoryView {
  readonly records: readonly HistoryRecord[];
  readonly verified: number;
  /** Every record whose chain or certificate does not verify, newest first. */
  readonly broken: readonly { readonly record_id: string; readonly reason: string }[];
}

interface Decision {
  readonly e: EventEnvelope;
  readonly pos: number;
}

const sha256 = (bytes: Buffer | string): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export interface HistoryOptions {
  readonly consumerRoot: string;
  readonly events: readonly EventEnvelope[];
  readonly state: FactoryState;
  readonly roles: readonly Role[];
  readonly subjectOf: (runId: string) => Subject;
  readonly now: Date;
}

function levelFor(roles: readonly Role[], subject: Subject): "full" | "summary" | null {
  if (anyRoleGrants("signed_history", roles, subject)) return "full";
  return anyRoleGrants("signed_history", roles, { ...subject, summary: true }) ? "summary" : null;
}

/** Every record the viewer may see, newest first, each with its integrity checked. */
export function buildHistory(opts: HistoryOptions): HistoryView {
  const { records, verified, broken } = historyAndStore(opts);
  return { records, verified, broken };
}

function historyAndStore(opts: HistoryOptions): HistoryView & { readonly stored: ReadonlyMap<string, StoredCertificate>; readonly evidence: ReadonlyMap<string, EvidenceCheck> } {
  const certs = readCertificates(opts.consumerRoot);
  const byId = new Map(certs.valid.map((c) => [c.certificate.certificate_id, c]));
  const unreadable = new Set(certs.unreadable.map((u) => u.path));
  const chainOk = new Map<string, boolean>();
  const chain = (runId: string): boolean => {
    if (!chainOk.has(runId)) chainOk.set(runId, verifyEventChain(runEventsPath(opts.consumerRoot, runId)).ok);
    return chainOk.get(runId)!;
  };
  const decisions: Decision[] = opts.events.map((e, pos) => ({ e, pos })).filter(({ e }) => e.type === "certify.decided" && e.unit_id);
  const records: HistoryRecord[] = [];
  const evidence = new Map<string, EvidenceCheck>();
  for (const { e } of decisions) {
    const level = levelFor(opts.roles, opts.subjectOf(e.run_id));
    if (!level) continue;
    const p = e.payload as { verdict: CertificateVerdict; certificate_id?: string | null; self_certified: boolean; certificate_digest?: string; assurance?: string; reasons?: { kind?: string }[] };
    // A new project's first change: held for a person's merge, never held at the gate for a failing check (ADR-110, ADR-112).
    const firstChange = p.verdict !== "CERTIFIED" && ((p.reasons ?? []).some((r) => r.kind === "no_required_gates") || opts.events.some((h) => h.unit_id === e.unit_id && h.type === "unit.halted" && (h.payload as { first_change?: boolean }).first_change === true));
    const merge = firstChange ? opts.events.find((m) => m.type === "unit.merged" && m.unit_id === e.unit_id) : undefined;
    const id = p.certificate_id ?? null;
    const stored = id ? byId.get(id) : undefined;
    const bytes = stored ? readFileSync(join(opts.consumerRoot, stored.path)) : undefined;
    const digest = bytes ? sha256(bytes) : p.certificate_digest ?? null;
    const age = opts.now.getTime() - Date.parse(e.ts);
    let integrity: Integrity = { status: "verified" };
    let state: RecordState = p.verdict === "CERTIFIED" ? "certified" : firstChange ? "first_change" : "held";
    if (!chain(e.run_id)) integrity = { status: "broken", reason: `the event log of run ${e.run_id} does not verify` };
    else if (id && !stored) {
      const bad = [...unreadable].find((path) => path.endsWith(`/${id}.json`));
      if (bad) integrity = { status: "broken", reason: `certificate ${id} is unreadable or malformed at ${bad}` };
      else if (p.verdict === "CERTIFIED" && age < SEALING_WINDOW_MS) {
        state = "sealing";
        integrity = { status: "pending" };
      } else integrity = { status: "broken", reason: `certificate ${id} is missing from .terafactory/certificates` };
    } else if (stored && p.certificate_digest && p.certificate_digest !== digest) {
      integrity = { status: "broken", reason: `certificate ${id} changed after its decision was recorded` };
    } else if (stored && stored.certificate.verdict !== p.verdict) {
      integrity = { status: "broken", reason: `certificate ${id} says ${stored.certificate.verdict} but the decision recorded ${p.verdict}` };
    }
    if (stored && integrity.status === "verified") {
      // Written here, so its evidence was too: a record gone or changed on disk breaks it, as certify verify says.
      const check = checkLocalEvidence(opts.consumerRoot, stored.certificate, true);
      evidence.set(id!, check);
      // Which gate changed is shown only to roles that read gate outcomes (recordDetail); the reason names none.
      if (check.kind === "broken") integrity = { status: "broken", reason: `the evidence behind certificate ${id} changed after it was sealed (${check.problems.length} of ${check.checked} ${check.checked === 1 ? "record" : "records"})` };
    }
    const unit = opts.state.units[e.unit_id!];
    records.push({
      record_id: id ?? e.event_id, certificate_id: id, run_id: e.run_id, unit_id: e.unit_id!, state, verdict: p.verdict, self_certified: p.self_certified,
      // The certificate itself when it is here; else what the decision recorded, in the same words.
      assurance: stored ? assuranceLabel(stored.certificate) : p.assurance ?? verifierLabel(p.self_certified ? "self_certified" : "independent"),
      agent: unit?.agent ?? null, revision: stored?.certificate.subject.commit ?? unit?.revision?.commit ?? null, digest, decided_at: e.ts, integrity, level,
      ...(merge ? { merged_by: (merge.payload as { merged_by?: string | null }).merged_by ?? null } : {}),
    });
  }
  records.sort((a, b) => (a.decided_at < b.decided_at ? 1 : a.decided_at > b.decided_at ? -1 : a.record_id < b.record_id ? 1 : -1));
  return {
    records,
    verified: records.filter((r) => r.integrity.status === "verified").length,
    broken: records.flatMap((r) => (r.integrity.status === "broken" ? [{ record_id: r.record_id, reason: r.integrity.reason }] : [])),
    stored: byId,
    evidence,
  };
}

/** One FR-PROV-01 field: its value when recorded, else null (the page says "Not recorded yet"). */
export interface ProvenanceField {
  readonly field: string;
  readonly value: string | null;
}

export interface RecordDetail {
  readonly record: HistoryRecord;
  /** The change's title as intake recorded it, or null. */
  readonly title: string | null;
  /** The unit's source key and the ticket's link in its tracker, when intake recorded one. */
  readonly source?: string | null;
  readonly url?: string | null;
  readonly attempts: number | null;
  readonly previous: string | null;
  readonly next: string | null;
  readonly policy: { readonly ref: string; readonly digest: string } | null;
  readonly verifier: Certificate["verifier"] | null;
  readonly checks: readonly { readonly gate_id: string; readonly outcome: string; readonly required: boolean; readonly evidence_id?: string }[] | null;
  readonly provenance: readonly ProvenanceField[] | null;
  readonly signature: { readonly status: "valid"; readonly key_id: string } | { readonly status: "invalid" | "unsigned"; readonly reason: string } | { readonly status: "not_checked" };
  readonly evidence_root: "match" | "mismatch" | "absent";
  /** The certificate's evidence re-read from this repository; problems name gates only for roles that read gate outcomes. */
  readonly evidence: { readonly status: "intact"; readonly checked: number } | { readonly status: "changed"; readonly checked: number; readonly problems: readonly { readonly gate_id: string | null; readonly reason: string }[] } | { readonly status: "not_checked" };
  readonly in_toto: "present" | "missing" | "mismatch";
  readonly storage: { readonly certificate: string; readonly statement: string | null } | null;
  /** The unit's pull request; url only when the loop recorded an http(s) one. */
  readonly pr: { readonly number: number; readonly url: string | null } | null;
  readonly verify_command: string | null;
}

export type RecordLookup = { readonly kind: "ok"; readonly detail: RecordDetail; readonly evidenceSent: boolean } | { readonly kind: "missing" };

/**
 * One record for the page. Evidence ids go only to a viewer whose every
 * role reads full gate evidence (the caller audits that read before
 * sending); provenance only at `full` level.
 */
export async function recordDetail(opts: HistoryOptions, recordId: string, verify?: (c: Certificate) => Promise<VerifyResult>): Promise<RecordLookup> {
  const h = historyAndStore(opts);
  const i = h.records.findIndex((r) => r.record_id === recordId);
  if (i === -1) return { kind: "missing" };
  const record = h.records[i]!;
  const stored = record.certificate_id ? h.stored.get(record.certificate_id) : undefined;
  const c = stored?.certificate;
  const subject = opts.subjectOf(record.run_id);
  const fullEvidence = anyRoleGrants("gate_evidence", opts.roles, subject);
  const outcomes = fullEvidence || anyRoleGrants("gate_evidence", opts.roles, { ...subject, summary: true });
  const checks = c && outcomes
    ? [...c.checks.required.map((k) => ({ ...k, required: true })), ...c.checks.optional.map((k) => ({ ...k, required: false }))]
      .map((k) => ({ gate_id: k.gate_id, outcome: k.outcome, required: k.required, ...(fullEvidence ? { evidence_id: k.evidence_id } : {}) }))
    : null;
  const unit = opts.state.units[record.unit_id];
  const run = opts.state.runs[record.run_id];
  const unitEvents = opts.events.filter((e) => e.unit_id === record.unit_id && e.run_id === record.run_id);
  // The record the certificate binds, read back by its digest: a record that changed after signing does not match and is not shown.
  const runDir = join(runtimeDir(opts.consumerRoot), "runs", record.run_id);
  const p = c?.provenance ? provenanceByDigest(runDir, record.unit_id, c.provenance.record_digest) : null;
  const provenanceNote = !c?.provenance || p ? "" : latestProvenance(runDir, record.unit_id) ? " (the record on disk no longer matches this certificate)" : " (not in this checkout)";
  const filesWritten = p ? p.execution.files_written : [...new Set(unitEvents.flatMap((e) => (e.type === "attempt.finished" ? ((e.payload as { files_written?: string[] }).files_written ?? []) : [])))].sort();
  const interventions = p ? (p.interventions ?? []) : unitEvents.filter((e) => e.type === "operator_action").map((e) => ({ actor: { id: e.actor.id }, action: "operator action" }));
  const calls = p?.execution.tool_calls;
  const cost = p?.execution.cost;
  const provenance: ProvenanceField[] | null = record.level !== "full" ? null : [
    { field: "Agent", value: p?.agent?.id ?? unit?.agent ?? null },
    { field: "Agent version", value: p?.agent?.version ?? null },
    { field: "Model", value: p?.model?.name ? [p.model.name, p.model.provider ? `from ${p.model.provider}` : null, p.model.reasoning_effort ? `${p.model.reasoning_effort} reasoning` : null].filter(Boolean).join(", ") : null },
    { field: "Runner", value: p?.runner?.kind ? `${p.runner.kind}${p.agent?.protocol ? ` over ${p.agent.protocol}` : ""}` : null },
    { field: "Prompt digest", value: p?.inputs?.prompt_digest ?? null },
    { field: "Policy digest", value: p?.inputs?.policy_digest ?? c?.policy.digest ?? run?.policy_digest ?? null },
    { field: "WORKFLOW.md digest", value: p?.inputs?.workflow_digest ?? null },
    { field: "Transcript hash", value: p?.execution.transcript_digest ?? null },
    { field: "Tool-call summary", value: calls ? `${calls.count} ${calls.count === 1 ? "call" : "calls"}${Object.keys(calls.by_kind ?? {}).length > 0 ? ` (${Object.entries(calls.by_kind ?? {}).map(([k, n]) => `${n} ${k.replace(/_/g, " ")}`).join(", ")})` : ""}, ${calls.blocked_by_policy} blocked by policy` : null },
    { field: "Files written", value: filesWritten.length > 0 ? filesWritten.join(", ") : null },
    // Only what the agent reported: a price or token count it never sent is left out, not shown as zero.
    { field: "Cost", value: cost ? [cost.usd > 0 ? `$${cost.usd.toFixed(2)}${cost.usd_source === "rate_card" ? " priced from the rate card" : ""}` : null, cost.tokens_in + cost.tokens_out > 0 ? `${(cost.tokens_in + cost.tokens_out).toLocaleString("en-US")} tokens` : null, `${Math.round(cost.duration_ms / 1000)} s of agent time`].filter(Boolean).join(", ") : unit?.cost?.usd ? `$${unit.cost.usd.toFixed(2)}` : null },
    { field: "Human interventions", value: interventions.length === 0 ? "None" : interventions.map((v) => `${v.action} by ${v.actor.id}`).join("; ") },
    { field: "Provenance record", value: c?.provenance ? `${c.provenance.completeness}, ${c.provenance.record_digest}${provenanceNote}` : null },
  ];
  let signature: RecordDetail["signature"] = { status: "not_checked" };
  if (c && !c.signature) signature = { status: "unsigned", reason: "the certificate carries no signature" };
  else if (c && verify) {
    const v = await verify(c);
    signature = v.valid ? { status: "valid", key_id: v.key_id }
      : v.reason === "verifier_unavailable" ? { status: "not_checked" }
      : v.reason === "unsigned" ? { status: "unsigned", reason: `the ${v.part === "evidence_root" ? "evidence root" : "certificate"} carries no signature` }
      : { status: "invalid", reason: `${v.part === "evidence_root" ? "evidence root" : "certificate"}: ${v.reason.replace(/_/g, " ")}` };
  }
  let inToto: RecordDetail["in_toto"] = "missing";
  if (stored?.statementPath && c) {
    try {
      inToto = readFileSync(join(opts.consumerRoot, stored.statementPath), "utf8") === canonicalJson(toInTotoStatement(c)) ? "present" : "mismatch";
    } catch {
      // A statement that cannot be rebuilt from the certificate (a short commit) does not match it.
      inToto = "mismatch";
    }
  }
  const ev = record.certificate_id ? h.evidence.get(record.certificate_id) : undefined;
  const evidence: RecordDetail["evidence"] = ev?.kind === "intact" ? { status: "intact", checked: ev.checked }
    : ev?.kind === "broken" ? { status: "changed", checked: ev.checked, problems: ev.problems.map((x) => ({ gate_id: outcomes ? x.gate_id : null, reason: x.reason })) }
    : { status: "not_checked" };
  return {
    kind: "ok",
    evidenceSent: checks !== null && fullEvidence,
    detail: {
      record, title: run?.title ?? null, source: run?.source ?? null, url: run?.url ?? null, attempts: unit ? unit.attempts?.length ?? 0 : null,
      previous: h.records[i + 1]?.record_id ?? null, next: h.records[i - 1]?.record_id ?? null,
      policy: c ? c.policy : null, verifier: c ? c.verifier : null, checks, provenance, signature,
      evidence_root: !c?.evidence_root ? "absent" : c.evidence_root.digest === evidenceRootOf(c) ? "match" : "mismatch",
      evidence,
      in_toto: inToto,
      storage: stored ? { certificate: stored.path, statement: stored.statementPath } : null,
      pr: unit?.pr?.number ? { number: unit.pr.number, url: unit.pr.url ?? null } : null,
      verify_command: stored && existsSync(join(opts.consumerRoot, stored.path)) ? `terafactory certify verify ${stored.path}` : null,
    },
  };
}

export type TamperLookup = { readonly kind: "ok"; readonly check: TamperCheck } | { readonly kind: "missing" } | { readonly kind: "unavailable"; readonly reason: string };

/**
 * The tamper trials for one record the viewer may read. Only a
 * record that verifies and is validly signed has something to prove: on any
 * other the checks already refuse the original.
 */
export async function recordTamperCheck(opts: HistoryOptions, recordId: string, verify: (c: Certificate) => Promise<VerifyResult>): Promise<TamperLookup> {
  const found = await recordDetail(opts, recordId, verify);
  if (found.kind === "missing") return found;
  const { record, signature } = found.detail;
  const stored = record.certificate_id ? readCertificates(opts.consumerRoot).valid.find((c) => c.certificate.certificate_id === record.certificate_id) : undefined;
  if (!stored) return { kind: "unavailable", reason: "this record has no certificate in this repository" };
  if (record.integrity.status !== "verified") return { kind: "unavailable", reason: "this record does not verify as it is, so there is nothing to protect" };
  if (signature.status !== "valid") return { kind: "unavailable", reason: "this certificate is not signed; turn signing on for the changes that follow" };
  const showGate = anyRoleGrants("gate_evidence", opts.roles, { ...opts.subjectOf(record.run_id), summary: true });
  return { kind: "ok", check: await tamperCheck(opts.consumerRoot, stored.certificate, verify, showGate) };
}
