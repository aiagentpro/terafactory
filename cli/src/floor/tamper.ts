// "See what tampering does" on a signed record (FR-CERT-04,
// design.md §13.7). The real checks run against copies changed in memory:
// the certificate through the same verifier as `certify verify`, one
// evidence record through the store's own read checks and the same
// evidence check. Nothing on disk changes, and the original is checked
// again afterwards to show it.

import { checkLocalEvidence, type EvidenceCheck } from "../certify/evidence-check.ts";
import type { VerifyResult } from "../certify/sign.ts";
import { EvidenceStore } from "../evidence/store.ts";
import type { Certificate } from "../types/generated/certificate.ts";

export interface TamperTrial {
  /** What was changed in the copy, in words. */
  readonly changed: string;
  readonly refused: boolean;
  /** The verifier's own answer: `<part>: <reason>`, or VERIFIED. */
  readonly result: string;
}

export interface TamperCheck {
  readonly certificate: TamperTrial;
  /** Null when the certificate's evidence is not in this repository. */
  readonly evidence: TamperTrial | null;
  /** The certificate and its evidence on disk still verify after both trials. */
  readonly original_intact: boolean;
}

const verdictOf = (v: VerifyResult): string => (v.valid ? "VERIFIED" : `${v.part}: ${v.reason}`);
const evidenceVerdict = (e: EvidenceCheck): string => (e.kind === "broken" ? `evidence: ${e.problems.map((p) => p.reason).join(", ")}` : e.kind === "intact" ? "VERIFIED" : "evidence: not in this repository");

/**
 * Runs both trials on `certificate`, whose first passing check is the one
 * changed. `showGate` names that gate in the result (roles that read gate
 * outcomes); otherwise it is "one check".
 */
export async function tamperCheck(repoRoot: string, certificate: Certificate, verify: (c: Certificate) => Promise<VerifyResult>, showGate: boolean): Promise<TamperCheck> {
  const checks = [...certificate.checks.required, ...certificate.checks.optional];
  const target = checks.find((c) => c.outcome === "PASS") ?? checks[0]!;
  const which = showGate ? `the ${target.gate_id} check` : "one check";
  const from = target.outcome === "PASS" ? "Passed" : target.outcome;
  const to = target.outcome === "PASS" ? "FAIL" : "PASS";

  const copy = structuredClone(certificate);
  const inCopy = [...copy.checks.required, ...copy.checks.optional].find((c) => c.evidence_id === target.evidence_id && c.gate_id === target.gate_id)!;
  inCopy.outcome = to;
  const certVerdict = await verify(copy);

  const store = new EvidenceStore({ repoRoot });
  const stored = store.listForTree(certificate.subject.tree);
  const original = stored.find((s) => s.status === "valid" && s.record.evidence_id === target.evidence_id);
  let evidence: TamperTrial | null = null;
  if (original?.status === "valid") {
    const altered = store.recheck(original, { ...structuredClone(original.record), outcome: to });
    const result = checkLocalEvidence(repoRoot, certificate, true, stored.map((s) => (s === original ? altered : s)));
    evidence = { changed: `${which} changed from ${from} to ${to === "FAIL" ? "Failed" : "Passed"} in a copy of its evidence record`, refused: result.kind !== "intact", result: evidenceVerdict(result) };
  }

  const again = await verify(certificate);
  const onDisk = checkLocalEvidence(repoRoot, certificate, true);
  return {
    certificate: { changed: `${which} changed from ${from} to ${to === "FAIL" ? "Failed" : "Passed"} in a copy of the certificate`, refused: !certVerdict.valid, result: verdictOf(certVerdict) },
    evidence,
    original_intact: again.valid && onDisk.kind === "intact",
  };
}
