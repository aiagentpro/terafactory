// Verifying a certificate the way an auditor would (FR-CERT-04): the
// signing provider and keyring come from the trusted policy commit, never
// from the revision under test. Shared by `terafactory certify verify`,
// `terafactory index` and the floor's signed record page.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { defaultBase } from "../services/config-commit.ts";
import { checkLocalEvidence, type EvidenceCheck } from "./evidence-check.ts";
import { attestationsFor } from "./attestation.ts";
import { recomputeCoverage } from "./controls.ts";
import { protocolFor } from "./certificate.ts";
import { extensions } from "../extension/registry.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { resolveTrustedPolicy } from "./policy-ref.ts";
import { keyringFrom, readTrustedKeyring, verifyCertificate, type VerifyResult } from "./sign.ts";
import { RECORDS_KEYRING } from "./records.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import type { CertificateSectionName } from "../extension/extension.ts";
import type { SigningKeyring } from "../types/generated/signing-keyring.ts";
import { configPathFor, settingsManaged } from "../config/managed-settings.ts";

/**
 * Verifies `certificate` against the keyring at the trusted policy ref;
 * throws PolicyResolutionError when that ref cannot be read. `localBaseBranch`
 * is the trusted branch of a repository with no remote at all, as the loop
 * certifies it (an account-free project); a remote always wins.
 */
export async function verifyAgainstTrustedPolicy(repoRoot: string, certificate: Certificate, policyRef?: string, localBaseBranch?: string): Promise<VerifyResult> {
  const policy = await resolveTrustedPolicy({ repoRoot, ...(policyRef ? { policyRef } : {}), ...(localBaseBranch ? { localBaseBranch } : {}) });
  const { provider, keyring: keyringPath } = policy.config.signing;
  const keyring = provider === "none" ? undefined : readTrustedKeyring(repoRoot, policy.commit, keyringPath);
  try {
    return await verifyCertificate(certificate, { repoRoot, provider, ...(keyring ? { keyringPath: keyring.path } : {}) });
  } finally {
    keyring?.cleanup();
  }
}

/** The trusted branch of a repository with no remote, as the loop certified it; undefined outside a terafactory project. */
export function localTrustedBase(repoRoot: string): string | undefined {
  return existsSync(configPathFor(repoRoot)) ? defaultBase(repoRoot) : undefined;
}

export type RepositoryVerification =
  | { readonly verified: true; readonly key_id: string; readonly evidence: Exclude<EvidenceCheck, { kind: "broken" }> }
  | { readonly verified: false; readonly reason: string; /** Sections the certificate carries that this edition cannot recompute, so it refuses to vouch for them. */ readonly unverified_sections?: readonly CertificateSectionName[] };

/**
 * The whole `certify verify` check of a certificate in `repoRoot`: both
 * signatures against the trusted keyring, then every evidence record it
 * names that is (or, with `ownCertificate`, must be) in the repository, or
 * in `recordsRoot` when the records were read from the records branch
 *. Throws PolicyResolutionError when the trusted ref cannot be read.
 */
export async function verifyInRepository(repoRoot: string, certificate: Certificate, ownCertificate: boolean, policyRef?: string, recordsRoot: string = repoRoot): Promise<RepositoryVerification> {
  const protocol = protocolProblem(certificate);
  if (protocol) return { verified: false, reason: `protocol: ${protocol}` };
  // A hosted project's certificate names the platform's settings, which a clone does not have: its records carry the keyring (ADR-090 D4).
  const carried = HOSTED_POLICY.test(certificate.policy.ref) && !settingsManaged(repoRoot) ? join(recordsRoot, RECORDS_KEYRING) : null;
  const result = carried && existsSync(carried)
    ? await verifyAgainstKeyring(certificate, repoRoot, carried)
    : await verifyAgainstTrustedPolicy(repoRoot, certificate, policyRef, localTrustedBase(repoRoot));
  if (!result.valid) return { verified: false, reason: `${result.part}: ${result.reason}` };
  // The signature covers the certificate; the evidence on disk is checked separately.
  const evidence = checkLocalEvidence(recordsRoot, certificate, ownCertificate);
  if (evidence.kind === "broken") return { verified: false, reason: `evidence: ${evidence.problems.map((p) => `${p.gate_id} ${p.evidence_id} ${p.reason}`).join("; ")}` };
  // Per-control coverage recomputes as the certifier computed it, its sign-offs still bound (FR-REG-01).
  const coverage = recomputeCoverage(certificate, attestationsFor(recordsRoot, certificate.subject));
  if (coverage.length > 0) return { verified: false, reason: `controls: ${coverage.join("; ")}` };
  // Sections an extension derives from the evidence recompute from it; a section no registered extension can recompute is refused, never passed over.
  const unverified = extensions.unverifiedSections(certificate);
  if (unverified.length > 0) return { verified: false, reason: `not verified by this edition: the certificate's ${unverified.join(" and ")} section${unverified.length > 1 ? "s" : ""} cannot be recomputed here`, unverified_sections: unverified };
  if (evidence.kind === "intact") {
    const records = new Map(new EvidenceStore({ repoRoot: recordsRoot }).listForTree(certificate.subject.tree).flatMap((s) => (s.status === "valid" ? [[s.record.evidence_id, s.record] as const] : [])));
    const why = extensions.recomputeCertificate(certificate, records);
    if (why) return { verified: false, reason: why };
  }
  return { verified: true, key_id: result.key_id, evidence };
}

/** Why a certificate's protocol is not the one its content needs: one this verifier does not know may carry a section it cannot recompute, so it is refused, never passed over. */
export function protocolProblem(certificate: Pick<Certificate, "schema_version" | "equivalence" | "measurements">): string | null {
  const protocol = protocolFor(certificate);
  const carries = [...(certificate.equivalence ? ["an equivalence section"] : []), ...(certificate.measurements ? ["measurements"] : [])];
  return certificate.schema_version === protocol ? null : `${certificate.schema_version} is not ${protocol}, the protocol of a certificate ${carries.length > 0 ? `with ${carries.join(" and ")}` : "without an equivalence section"}`;
}

// The trusted policy of a hosted project: the platform's settings at a version (ADR-085).
const HOSTED_POLICY = /^terafactory:settings@v\d+$/;

/** Verifies `certificate` against a keyring the records branch carries, signed as the platform signs (SSH). */
async function verifyAgainstKeyring(certificate: Certificate, repoRoot: string, path: string): Promise<VerifyResult> {
  const keyring = keyringFrom(readFileSync(path, "utf8"), "the records branch's keyring");
  try {
    return await verifyCertificate(certificate, { repoRoot, provider: "ssh", keyringPath: keyring.path });
  } finally {
    keyring.cleanup();
  }
}

export interface TrustedSigning {
  readonly provider: string;
  readonly policy_ref: string;
  readonly policy_digest: string;
  /** The public keyring at the trusted commit; null when the provider is `none` or the ref holds none. */
  readonly keyring: SigningKeyring | null;
}

/** What verifies a repository's certificates: its trusted policy's signing provider and public keyring, read as `verifyAgainstTrustedPolicy` reads them. */
export async function trustedSigning(repoRoot: string, policyRef?: string): Promise<TrustedSigning> {
  const localBaseBranch = localTrustedBase(repoRoot);
  const policy = await resolveTrustedPolicy({ repoRoot, ...(policyRef ? { policyRef } : {}), ...(localBaseBranch ? { localBaseBranch } : {}) });
  const { provider, keyring: keyringPath } = policy.config.signing;
  const keyring = provider === "none" ? undefined : readTrustedKeyring(repoRoot, policy.commit, keyringPath);
  try {
    return { provider, policy_ref: policy.ref, policy_digest: policy.digest, keyring: keyring ? (JSON.parse(readFileSync(keyring.path, "utf8")) as SigningKeyring) : null };
  } finally {
    keyring?.cleanup();
  }
}
