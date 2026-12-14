// Re-checking a certificate's evidence where it lives (FR-CERT-02,
// design.md §9.4). A signature proves the certificate has not changed; it
// says nothing about evidence edited on disk afterwards. When the evidence
// records a certificate names are in this repository, each is re-read and
// must still be intact (its content hash and artifact blobs) and must be
// the exact record the certificate sealed (its evidence_digest).

import { EvidenceStore, type StoredEvidence } from "../evidence/store.ts";
import type { Certificate } from "../types/generated/certificate.ts";

export type EvidenceProblem = {
  readonly gate_id: string;
  readonly evidence_id: string;
  /** `missing`, a store defect (content_hash_mismatch, artifact_missing, …) or `evidence_digest_mismatch`. */
  readonly reason: string;
};

export type EvidenceCheck =
  /** None of the certificate's evidence is in this repository: only the certificate could be verified. */
  | { readonly kind: "not_local" }
  | { readonly kind: "intact"; readonly checked: number }
  | { readonly kind: "broken"; readonly checked: number; readonly problems: readonly EvidenceProblem[] };

/**
 * Re-reads every evidence record the certificate names from the repository's
 * store. `expectLocal` — the certificate was written in this repository, so
 * its evidence was too — turns an absent record into `missing` instead of
 * `not_local`, so deleting the evidence cannot pass as "kept elsewhere".
 * `stored` replaces the read of the subject tree's records (the floor's
 * tamper check passes one changed in memory).
 */
export function checkLocalEvidence(repoRoot: string, certificate: Certificate, expectLocal = false, stored: readonly StoredEvidence[] = new EvidenceStore({ repoRoot }).listForTree(certificate.subject.tree)): EvidenceCheck {
  const named = [...certificate.checks.required, ...certificate.checks.optional].filter((c) => c.evidence_id !== "");
  if (stored.length === 0 && !expectLocal) return { kind: "not_local" };
  const byId = new Map(stored.map((s) => [s.status === "valid" ? s.record.evidence_id : (s.path.split("/").pop() ?? "").replace(/\.yaml$/, ""), s]));
  const problems: EvidenceProblem[] = [];
  for (const c of named) {
    const s = byId.get(c.evidence_id);
    if (!s) problems.push({ gate_id: c.gate_id, evidence_id: c.evidence_id, reason: "missing" });
    else if (s.status === "defective") problems.push({ gate_id: c.gate_id, evidence_id: c.evidence_id, reason: s.defect });
    else if (s.record.content_hash !== c.evidence_digest) problems.push({ gate_id: c.gate_id, evidence_id: c.evidence_id, reason: "evidence_digest_mismatch" });
  }
  return problems.length === 0 ? { kind: "intact", checked: named.length } : { kind: "broken", checked: named.length, problems };
}
