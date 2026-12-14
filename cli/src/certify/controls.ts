// Per-control coverage (design §12.7, FR-REG-01): one result per
// control the policy's packs declare, from the same evidence the certifier
// already evaluates and the attestations bound to the subject. PROVEN only
// when every named check has a usable PASS and every named attestation is
// bound; NOT_PROVEN on any other outcome or a missing attestation;
// NOT_ASSESSED when a control names nothing; NOT_APPLICABLE when a scoped
// control's paths are untouched by the change (ADR-075). Fail-closed and
// deterministic, so `certify verify` recomputes the same.

import type { Certificate } from "../types/generated/certificate.ts";
import type { ControlAttestation } from "../types/generated/control-attestation.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { LoadedPack } from "../packs/load.ts";
import { globToRegExp } from "../routing/ticket-class.ts";

export type ControlCoverage = NonNullable<Certificate["controls"]>[number];
export type PackControl = LoadedPack["controls"][number];

/** Coverage as a control entry's own evidence, sign-offs and scope give it: the rule every surface and verifier applies. */
export function coverageOf(c: Pick<ControlCoverage, "evidence" | "attestations" | "scope">): ControlCoverage["coverage"] {
  if (c.scope && c.scope.touched.length === 0) return "NOT_APPLICABLE";
  if (c.evidence.length === 0 && c.attestations.length === 0) return "NOT_ASSESSED";
  return c.evidence.every((e) => e.outcome === "PASS") && c.attestations.every((a) => a.attestation_id !== undefined) ? "PROVEN" : "NOT_PROVEN";
}

/**
 * Recomputes a certificate's sealed coverage the way `certify verify` does
 * (FR-REG-01): each control's coverage from its own entries, each check's
 * outcome and evidence id against the certificate's own check results, and
 * each named attestation still on disk, intact and bound to the subject.
 * Returns what does not hold; empty when coverage recomputes identically.
 */
export function recomputeCoverage(certificate: Pick<Certificate, "controls" | "checks">, attestations: readonly ControlAttestation[]): string[] {
  const checks = new Map([...certificate.checks.required, ...certificate.checks.optional].map((c) => [c.gate_id, c]));
  return (certificate.controls ?? []).flatMap((c) => {
    const problems: string[] = [];
    if (coverageOf(c) !== c.coverage) problems.push(`${c.control_id}: coverage ${c.coverage} does not follow from its evidence`);
    if (c.scope && c.scope.touched.some((f) => !inScope(c.scope!.paths, f))) problems.push(`${c.control_id}: a touched file is outside its paths`);
    for (const e of c.evidence) {
      const sealed = checks.get(e.gate_id);
      if (e.outcome !== (sealed?.outcome ?? "NOT_RUN") || (e.evidence_id ?? "") !== (sealed?.evidence_id ?? "")) problems.push(`${c.control_id}: ${e.gate_id} is not the certificate's own result`);
    }
    for (const a of c.attestations.filter((x) => x.attestation_id !== undefined)) {
      if (!attestations.some((x) => x.attestation_id === a.attestation_id && x.rule_id === a.rule_id && x.by === a.by)) problems.push(`${c.control_id}: attestation ${a.attestation_id} is not bound to this revision`);
    }
    return problems;
  });
}

/**
 * What a sealed control still lacks, in words: each named check that did not
 * pass, each attestation not given. Gate, rule and role names are code
 * spans: identifiers, so a rule named for approval reads as a name, never as
 * a request to a person (writeback.ts, principle G.1).
 */
export function controlGaps(c: Pick<ControlCoverage, "evidence" | "attestations" | "scope">): string[] {
  if (coverageOf(c) === "NOT_APPLICABLE") return [];
  const word = (o: string) => (o === "NOT_RUN" ? "did not run" : o === "FAIL" ? "failed" : "was inconclusive");
  return [...c.evidence.filter((e) => e.outcome !== "PASS").map((e) => `\`${e.gate_id}\` ${word(e.outcome)}`), ...c.attestations.filter((a) => !a.by).map((a) => `no \`${a.role}\` attestation of \`${a.rule_id}\` yet`)];
}

/** Why a scoped control did not apply, in words; undefined when it applied (ADR-075). */
export function notApplicableReason(c: Pick<ControlCoverage, "scope">): string | undefined {
  return c.scope && c.scope.touched.length === 0 ? `the change touches none of ${c.scope.paths.map((p) => `\`${p}\``).join(", ")}` : undefined;
}

function inScope(paths: readonly string[], file: string): boolean {
  return paths.some((g) => globToRegExp(g).test(file));
}

/**
 * Each control's coverage on a change. `changed` is the files the change
 * touched from its base; undefined when unknown, and then a scoped control
 * applies (fail closed, ADR-075).
 */
export function controlCoverage(controls: readonly PackControl[], latest: ReadonlyMap<string, EvidenceRecord>, attestations: readonly ControlAttestation[], changed?: readonly string[]): ControlCoverage[] {
  return controls.map((c) => {
    const scope = c.scope && changed ? { paths: [...c.scope] as [string, ...string[]], touched: changed.filter((f) => inScope(c.scope!, f)) } : undefined;
    const checks = c.proven_by.checks ?? [];
    const needed = c.proven_by.attestations ?? [];
    const evidence = checks.map((gate_id) => {
      const r = latest.get(gate_id);
      return { gate_id, outcome: r?.outcome ?? "NOT_RUN" as const, ...(r ? { evidence_id: r.evidence_id } : {}) };
    });
    const signed = needed.map((n) => {
      // The latest sign-off for the rule by someone holding its role.
      const a = attestations.filter((x) => x.rule_id === n.rule_id && x.role === n.role).at(-1);
      return { rule_id: n.rule_id, role: n.role, ...(a ? { attestation_id: a.attestation_id, by: a.by } : {}) };
    });
    return { control_id: c.control_id, framework: c.framework, coverage: coverageOf({ evidence, attestations: signed, ...(scope ? { scope } : {}) }), ...(scope ? { scope } : {}), evidence, attestations: signed };
  });
}
