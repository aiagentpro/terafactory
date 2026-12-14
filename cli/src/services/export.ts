// The audience-scoped export (W6-FLOOR-005, design.md §13.5, FR-FLOOR-05):
// one run, or one unit of it, as a self-contained HTML report plus its JSON
// sidecar (factory/schema/contracts/export.schema.yaml), built from the same
// read model as every other surface. A field appears only if both the
// audience and the person exporting could read it on the floor; the report
// embeds its own content hash, the certificate digest and every evidence
// digest, so `terafactory export verify` can check it offline.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalDigest, canonicalJson, sha256Digest } from "../runtime/canonical-json.ts";
import { EvidenceStore, computeEvidenceHash } from "../evidence/store.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import { AuthzDeniedError, anyRoleGrants, runVisible, type Capability, type Subject } from "../floor/authz.ts";
import { readCertificates } from "../floor/records.ts";
import { controlGaps, notApplicableReason } from "../certify/controls.ts";
import { runSettled } from "../floor/relationships.ts";
import { composedDocument, confirmedDocument, documentText } from "../packs/documents.ts";
import type { LoadedPack } from "../packs/load.ts";
import type { Identity } from "../floor/auth.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { ExportSidecar } from "../types/generated/export.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import type { CertificateVerdict, Persona } from "../types/generated/vocabulary.ts";

/** Field classes an export can carry; each is included only when both parties may read it. */
export type ExportField = "gate_outcomes" | "evidence" | "certificate" | "policy_digest";

export interface ExportReport {
  readonly schema_version: 1;
  readonly run: {
    readonly run_id: string;
    readonly source: string;
    readonly title: string | null;
    readonly status: "in_progress" | "terminal";
    readonly started_at: string;
    readonly ended_at: string | null;
    readonly policy_digest?: string | null;
  };
  readonly units: readonly {
    readonly unit_id: string;
    readonly state: string;
    readonly station: string;
    readonly attempts: number;
    readonly halt: { readonly halt_code: string; readonly recovery_actions: readonly string[] } | null;
    readonly timeline: readonly { readonly at: string; readonly to: string }[];
    readonly gates?: readonly { readonly gate_id: string; readonly outcome: string }[];
    readonly evidence?: readonly { readonly gate_id: string; readonly evidence_id: string; readonly digest: string }[];
    readonly certificate?: { readonly certificate_id: string; readonly verdict: CertificateVerdict; readonly digest: string } | null;
    /** Per pack control, as its certificate sealed it (FR-REG-02): what proved it, or its gap; with the certificate field. */
    readonly controls?: readonly { readonly control_id: string; readonly framework: string; readonly coverage: string; readonly proven_by: readonly string[]; readonly gaps: readonly string[]; readonly not_applicable?: string }[];
  }[];
  /** The documents a regulatory pack has terafactory keep (ADR-099): each one's confirmed version, as an assessor reads it; with the certificate field. */
  readonly documents?: readonly { readonly pack: string; readonly document: string; readonly title: string; readonly version: number; readonly digest: string; readonly confirmed_by: string; readonly confirmed_at: string; readonly text: string }[];
  /** Field classes the audience or the exporter may not read, so a reader knows what is missing and why. */
  readonly withheld: readonly ExportField[];
}

export interface ExportRequest {
  readonly consumerRoot: string;
  readonly runId: string;
  readonly unitId?: string;
  readonly audience: Persona;
  readonly exporter: Pick<Identity, "id" | "roles">;
  /** The exporter's authorization subject for the run (relationships as recorded). */
  readonly exporterSubject: Subject;
  readonly state: FactoryState;
  readonly events: readonly EventEnvelope[];
  readonly now: Date;
  readonly exportId: string;
  /** The packs switched on, whose kept documents the export carries (ADR-099). */
  readonly packs?: readonly LoadedPack[];
}

/** Each kept document's confirmed version, composed as it is read (Annex IV with its evidence). */
function keptDocuments(packs: readonly LoadedPack[]): NonNullable<ExportReport["documents"]> {
  return packs.flatMap((p) => (p.manifest.documents ?? []).flatMap((d) => {
    const v = confirmedDocument(p.projectRoot, p.id, d.id);
    if (!v?.confirmed) return [];
    return [{ pack: p.id, document: d.id, title: d.title, version: v.version, digest: v.digest, confirmed_by: v.confirmed.by, confirmed_at: v.confirmed.at, text: composedDocument(p, d, documentText(p.projectRoot, p.id, d.id, v.version)) }];
  }));
}

export interface ExportResult {
  readonly report: ExportReport;
  readonly sidecar: ExportSidecar;
  readonly html: string;
  readonly fileName: string;
}

export class ExportError extends Error {
  constructor(message: string, readonly failure_mode: "export.run_not_found" | "export.unit_not_found" | "export.invalid") {
    super(message);
    this.name = "ExportError";
  }
}

/**
 * The export is addressed to the audience of this run: a requester, the
 * engineer assigned, the reviewer of its revision. So the audience holds
 * the run's relationships; it still gets only what its role's rows grant.
 */
function audienceSubject(state: FactoryState, runId: string): Subject {
  return { runSettled: runSettled(state, runId), own: true, assigned: true, relevant: true, revision: true };
}

export function buildExport(req: ExportRequest): ExportResult {
  const run = req.state.runs[req.runId];
  if (!run) throw new ExportError(`no run ${req.runId}`, "export.run_not_found");
  const aud = audienceSubject(req.state, req.runId);
  const exp = req.exporterSubject;
  if (!runVisible(req.exporter.roles, exp)) throw new AuthzDeniedError("own_ticket_status", req.exporter.roles, `${req.exporter.id} may not see run ${req.runId}`);
  if (!runVisible([req.audience], aud)) throw new AuthzDeniedError("own_ticket_status", [req.audience], `the ${req.audience} audience may not see run ${req.runId}`);
  const both = (cap: Capability, extra: Subject = {}): boolean =>
    anyRoleGrants(cap, [req.audience], { ...aud, ...extra }) && anyRoleGrants(cap, req.exporter.roles, { ...exp, ...extra });

  const units = Object.entries(req.state.units).filter(([id, u]) => u.run_id === req.runId && (req.unitId === undefined || id === req.unitId)).sort(([a], [b]) => (a < b ? -1 : 1));
  if (req.unitId !== undefined && units.length === 0) throw new ExportError(`no unit ${req.unitId} in run ${req.runId}`, "export.unit_not_found");

  const may: Record<ExportField, boolean> = {
    gate_outcomes: both("gate_evidence", { summary: true }),
    evidence: both("gate_evidence"),
    certificate: both("signed_history", { summary: true }),
    policy_digest: both("policy", { summary: true }),
  };
  const store = new EvidenceStore({ repoRoot: req.consumerRoot });
  const certs = new Map(readCertificates(req.consumerRoot).valid.map((c) => [c.certificate.certificate_id, c]));
  const report: ExportReport = {
    schema_version: 1,
    run: {
      run_id: req.runId, source: run.source, title: run.title ?? null, status: run.status, started_at: run.started_at, ended_at: run.ended_at ?? null,
      ...(may.policy_digest ? { policy_digest: run.policy_digest } : {}),
    },
    units: units.map(([id, u]) => {
      const certificateId = u.certificate_id ?? null;
      const stored = certificateId ? certs.get(certificateId) : undefined;
      return {
        unit_id: id, state: u.state, station: u.station, attempts: u.attempts?.length ?? 0,
        halt: u.halt ? { halt_code: u.halt.halt_code, recovery_actions: [...u.halt.recovery_actions] } : null,
        timeline: req.events.filter((e) => e.run_id === req.runId && e.unit_id === id && (e.type === "unit.state_changed" || e.type === "unit.halted" || e.type === "unit.merged"))
          .map((e) => ({ at: e.ts, to: e.type === "unit.halted" ? "halted" : e.type === "unit.merged" ? ((e.payload as { certified?: boolean }).certified === true ? "merged outside the factory, certified" : "merged outside the factory, not certified") : String((e.payload as { to: string }).to) })),
        ...(u.merged ? { merged: { ...u.merged } } : {}),
        ...(may.gate_outcomes ? { gates: Object.entries(u.gates ?? {}).map(([gate_id, g]) => ({ gate_id, outcome: g.outcome })) } : {}),
        ...(may.evidence ? { evidence: store.listForUnit(id).filter((r) => r.run_id === req.runId).map((r) => ({ gate_id: r.gate_id, evidence_id: r.evidence_id, digest: r.content_hash })) } : {}),
        ...(may.certificate ? { certificate: stored ? { certificate_id: stored.certificate.certificate_id, verdict: stored.certificate.verdict, digest: sha256Digest(readFileSync(join(req.consumerRoot, stored.path))) } : null } : {}),
        ...(may.certificate && stored?.certificate.controls ? { controls: stored.certificate.controls.map((c) => ({
          control_id: c.control_id, framework: c.framework, coverage: c.coverage,
          proven_by: [...c.evidence.filter((e) => e.outcome === "PASS").map((e) => `${e.gate_id}${e.evidence_id ? ` (${e.evidence_id})` : ""}`), ...c.attestations.filter((a) => a.by).map((a) => `${a.rule_id} signed by ${a.by} as ${a.role}`)],
          gaps: controlGaps(c),
          ...(notApplicableReason(c) ? { not_applicable: notApplicableReason(c)! } : {}),
        })) } : {}),
      };
    }),
    ...(may.certificate && req.packs && keptDocuments(req.packs).length > 0 ? { documents: keptDocuments(req.packs) } : {}),
    withheld: (Object.keys(may) as ExportField[]).filter((f) => !may[f]),
  };
  const certificate = report.units.map((u) => u.certificate).find((c) => c) ?? null;
  const sidecar: ExportSidecar = {
    schema_version: 1,
    export_id: req.exportId,
    run_id: req.runId,
    ...(req.unitId !== undefined ? { unit_id: req.unitId } : {}),
    audience: req.audience,
    generated_at: req.now.toISOString(),
    redaction_applied: report.withheld.length > 0,
    certificate: certificate ? { certificate_id: certificate.certificate_id, verdict: certificate.verdict, digest: certificate.digest } : null,
    evidence_digests: report.units.flatMap((u) => u.evidence ?? []).map((e) => ({ ...e })),
    content_hash: canonicalDigest(report),
  };
  const check = contractValidator().check("export.schema.yaml", sidecar);
  if (!check.ok) throw new ExportError(`export sidecar violates export.schema.yaml: ${describeContractErrors(check.errors)}`, "export.invalid");
  return { report, sidecar, html: renderExportHtml(report, sidecar), fileName: `${req.exportId}.html` };
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
/** JSON inside a script element: `<` escaped so no string can close the element. */
const embed = (v: unknown): string => canonicalJson(v).replace(/</g, "\\u003c");

const FIELD_WORD: Readonly<Record<ExportField, string>> = {
  gate_outcomes: "check results", evidence: "evidence ids and digests", certificate: "the certificate", policy_digest: "the policy digest",
};

/** A single self-contained file: inline styles, no scripts to run, the report and sidecar embedded as data. */
export function renderExportHtml(report: ExportReport, sidecar: ExportSidecar): string {
  const r = report.run;
  const unitRows = report.units.map((u) => `
    <section>
      <h2>${esc(u.unit_id)} <small>${esc(u.state)} in ${esc(u.station)}</small></h2>
      <p>${u.attempts} ${u.attempts === 1 ? "attempt" : "attempts"}${u.halt ? `. Stopped: ${esc(u.halt.halt_code)}; recovery ${esc(u.halt.recovery_actions.join(" or "))}` : ""}</p>
      ${u.gates ? `<table><thead><tr><th>Check</th><th>Result</th></tr></thead><tbody>${u.gates.map((g) => `<tr><td>${esc(g.gate_id)}</td><td>${esc(g.outcome)}</td></tr>`).join("")}</tbody></table>` : ""}
      ${u.evidence && u.evidence.length > 0 ? `<table><thead><tr><th>Evidence</th><th>Check</th><th>Digest</th></tr></thead><tbody>${u.evidence.map((e) => `<tr><td><code>${esc(e.evidence_id)}</code></td><td>${esc(e.gate_id)}</td><td><code>${esc(e.digest)}</code></td></tr>`).join("")}</tbody></table>` : ""}
      ${u.certificate ? `<p>Certificate <code>${esc(u.certificate.certificate_id)}</code>: ${esc(u.certificate.verdict)}, digest <code>${esc(u.certificate.digest)}</code>.</p>` : ""}
      ${u.controls && u.controls.length > 0 ? `<table><thead><tr><th>Control</th><th>Evidence</th><th>Proved by, or the gap</th></tr></thead><tbody>${u.controls.map((c) => `<tr><td>${esc(c.control_id)}<br><small>${esc(c.framework)}</small></td><td>${esc(c.coverage === "PROVEN" ? "complete" : c.coverage === "NOT_PROVEN" ? "missing" : c.coverage === "NOT_APPLICABLE" ? "not required" : "not assessed")}</td><td>${esc(c.not_applicable ? `not required: ${c.not_applicable}` : (c.gaps.length > 0 ? c.gaps : c.proven_by).join("; "))}</td></tr>`).join("")}</tbody></table><p><small>Evidence for each control, not a statement of compliance.</small></p>` : ""}
      <table><thead><tr><th>When</th><th>Moved to</th></tr></thead><tbody>${u.timeline.map((t) => `<tr><td>${esc(t.at)}</td><td>${esc(t.to)}</td></tr>`).join("")}</tbody></table>
    </section>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>terafactory export ${esc(sidecar.export_id)}</title>
<style>
body{font-family:system-ui,sans-serif;color:#151A21;background:#FDFDFE;max-width:960px;margin:24px auto;padding:0 16px;line-height:1.45}
h1{font-size:22px}h2{font-size:17px;margin-top:28px}small{color:#4F5967;font-weight:400}
table{border-collapse:collapse;width:100%;margin:8px 0;font-size:13px}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid #DCE0E6}
code{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}.note{background:#EEF0F3;padding:10px 12px;border-radius:8px}
</style></head><body>
<h1>Run ${esc(r.run_id)}${r.title ? `: ${esc(r.title)}` : ""}</h1>
<p>Source ${esc(r.source)}. ${r.status === "terminal" ? "Ended" : "In progress"}; started ${esc(r.started_at)}${r.ended_at ? `, ended ${esc(r.ended_at)}` : ""}.${r.policy_digest ? ` Policy <code>${esc(r.policy_digest)}</code>.` : ""}</p>
<p class="note">Exported for the ${esc(sidecar.audience)} audience at ${esc(sidecar.generated_at)}.${report.withheld.length > 0 ? ` Not included, because this audience or the person exporting may not read it: ${report.withheld.map((f) => FIELD_WORD[f]).join(", ")}.` : " Nothing was withheld."}
Content hash <code>${esc(sidecar.content_hash)}</code>. Check it offline with <code>terafactory export verify ${esc(sidecar.export_id)}.html</code> in a clone of the repository.</p>
${unitRows}
${(report.documents ?? []).length > 0 ? `<h2>Documents kept by terafactory</h2>${(report.documents ?? []).map((d) => `<details><summary>${esc(d.title)}: version ${d.version}, confirmed by ${esc(d.confirmed_by)} at ${esc(d.confirmed_at)}, digest <code>${esc(d.digest)}</code></summary><pre style="white-space:pre-wrap">${esc(d.text)}</pre></details>`).join("")}` : ""}
<script type="application/json" id="tera-export-report">${embed(report)}</script>
<script type="application/json" id="tera-export-sidecar">${embed(sidecar)}</script>
</body></html>
`;
}

export interface VerifyFinding {
  readonly ok: boolean;
  readonly check: string;
  readonly detail: string;
}

function embedded(html: string, id: string): unknown {
  const m = new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`).exec(html);
  if (!m) throw new ExportError(`the file has no ${id} block`, "export.invalid");
  return JSON.parse(m[1]!.replace(/\\u003c/g, "<"));
}

/**
 * Verifies an export file: its report hashes to the sidecar's content hash,
 * the sidecar matches its contract and the report, the visible page is
 * exactly that report rendered, and, when the repository
 * is at hand, every evidence digest matches its record in the store and the
 * certificate digest matches the certificate file.
 */
export function verifyExport(html: string, repoRoot?: string): VerifyFinding[] {
  const report = embedded(html, "tera-export-report") as ExportReport;
  const sidecar = embedded(html, "tera-export-sidecar") as ExportSidecar;
  const findings: VerifyFinding[] = [];
  const shape = contractValidator().check("export.schema.yaml", sidecar);
  findings.push({ ok: shape.ok, check: "sidecar", detail: shape.ok ? "matches export.schema.yaml" : describeContractErrors(shape.errors) });
  const computed = canonicalDigest(report);
  findings.push({ ok: computed === sidecar.content_hash, check: "content_hash", detail: computed === sidecar.content_hash ? computed : `report hashes to ${computed}, sidecar says ${sidecar.content_hash}` });
  // What a reader sees is the report rendered: a page whose text was edited, even with its data intact, does not verify (found in rehearsal 4).
  const renders = renderExportHtml(report, sidecar) === html;
  findings.push({ ok: renders, check: "visible_page", detail: renders ? "the page reads exactly what the sealed report says" : "the page's text differs from the sealed report: it was edited after export" });
  const listed = report.units.flatMap((u) => u.evidence ?? []);
  const sameEvidence = canonicalJson(listed) === canonicalJson(sidecar.evidence_digests);
  findings.push({ ok: sameEvidence, check: "evidence_list", detail: sameEvidence ? `${listed.length} evidence digests` : "the report and sidecar list different evidence" });
  if (repoRoot) {
    const store = new EvidenceStore({ repoRoot });
    const records = new Map(report.units.flatMap((u) => store.listForUnit(u.unit_id)).map((r) => [r.evidence_id, r]));
    for (const e of listed) {
      const rec = records.get(e.evidence_id);
      const actual = rec ? computeEvidenceHash((({ content_hash: _h, ...rest }) => rest)(rec)) : null;
      findings.push({ ok: actual === e.digest, check: `evidence ${e.evidence_id}`, detail: actual === null ? "not in this repository's evidence store" : actual === e.digest ? "matches" : `store has ${actual}` });
    }
    if (sidecar.certificate) {
      const stored = readCertificates(repoRoot).valid.find((c) => c.certificate.certificate_id === sidecar.certificate!.certificate_id);
      const path = stored ? join(repoRoot, stored.path) : null;
      const digest = path && existsSync(path) ? sha256Digest(readFileSync(path)) : null;
      findings.push({ ok: digest === sidecar.certificate.digest, check: `certificate ${sidecar.certificate.certificate_id}`, detail: digest === null ? "not in this repository" : digest === sidecar.certificate.digest ? "matches" : `file hashes to ${digest}` });
    }
  }
  return findings;
}
