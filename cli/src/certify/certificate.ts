// Canonical certificate and in-toto statement (W2-CERT-008, FR-CERT-03).
// Every field is a function of the certification inputs —
// including certificate_id — so two producers given the same inputs emit
// byte-identical RFC 8785 serializations.

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Certificate } from "../types/generated/certificate.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { VerifierMode } from "../types/generated/vocabulary.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalDigest, canonicalJson } from "../runtime/canonical-json.ts";
import { newUlid } from "../runtime/ulid.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { CertifySubject, Evaluation, GateResult } from "./certifier.ts";
import { merkleRoot } from "./sign.ts";
import { extensions } from "../extension/registry.ts";

/** Protocol v0; becomes 1.0.0 after conformance. */
export const CERTIFICATE_PROTOCOL_VERSION = "0.1.0";
/** A certificate carrying an equivalence section: a verifier must recompute it, so one that cannot refuses it. */
export const EQUIVALENCE_PROTOCOL_VERSION = "0.2.0";
/** A certificate carrying measurements on the legacy platform, with or without equivalence. */
export const MEASUREMENTS_PROTOCOL_VERSION = "0.3.0";

/** The protocol a certificate's content needs: the newest section it carries decides. */
export function protocolFor(certificate: Pick<Certificate, "equivalence" | "measurements">): string {
  return certificate.measurements ? MEASUREMENTS_PROTOCOL_VERSION : certificate.equivalence ? EQUIVALENCE_PROTOCOL_VERSION : CERTIFICATE_PROTOCOL_VERSION;
}
export const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const CERTIFICATE_PREDICATE_TYPE = "https://terafactory.dev/certificate/v1";

export interface CertificateContext {
  readonly subject: CertifySubject;
  readonly policy: { readonly ref: string; readonly digest: string };
  readonly producer: { readonly version: string; readonly environment_id: string };
  readonly verifier: { readonly identity: string; readonly mode: VerifierMode };
  /** Certification time — an input like any other, never read from the clock here. */
  readonly certifiedAt: Date;
  /** The session provenance record of the attempt being certified (FR-PROV-01). */
  readonly provenance?: { readonly completeness: "complete" | "partial" | "unknown"; readonly record_digest: string };
  /** The trusted policy required no check of the project's own: the certificate says so, so it is never read as proof the project builds or tests. */
  readonly noProjectChecks?: boolean;
  /** Criteria whose hidden test the builder was shown (ADR-097): marked, never changing the verdict. */
  readonly revealed?: readonly string[];
  /** Baseline exceptions in force for the subject (ADR-069 D3); they never change the verdict. */
  readonly exceptions?: readonly { readonly exception_id: string; readonly gate_id: string; readonly fix: string; readonly granted_by: readonly string[]; readonly digest: string }[];
}

export type InTotoStatement = {
  readonly _type: typeof IN_TOTO_STATEMENT_TYPE;
  readonly predicateType: typeof CERTIFICATE_PREDICATE_TYPE;
  readonly subject: readonly { readonly name: string; readonly digest: { readonly sha1: string } }[];
  readonly predicate: Certificate;
};

export class CertificateError extends Error {
  readonly failure_mode = "certify.invalid_certificate";
  constructor(message: string) {
    super(message);
    this.name = "CertificateError";
  }
}

// A synthesized NOT_RUN has no record: empty id and digest say "no evidence", never a made-up one.
type CheckResult = Certificate["checks"]["required"][number];

/** A security gate's scan as its record states it, or undefined for any other gate or one not judged against a base. */
function securityOf(r: GateResult): CheckResult["security"] {
  if (!/^security\.(sast|secrets|deps)$/.test(r.gate_id)) return undefined;
  const s = r.record?.summary as { tool?: string; versions?: Record<string, string>; introduced?: number; preexisting?: number; fixed?: number; db?: { updated_at?: string | null }; excepted?: { rule: string; file: string; by: string; reason: string }[] } | undefined;
  if (s?.introduced === undefined) return undefined;
  return {
    tool: s.tool ?? "?", introduced: s.introduced, preexisting: s.preexisting ?? 0, fixed: s.fixed ?? 0,
    ...(s.versions && Object.keys(s.versions).length > 0 ? { versions: { ...s.versions } } : {}),
    ...(s.db?.updated_at ? { db_updated_at: s.db.updated_at } : {}),
    ...(s.excepted && s.excepted.length > 0 ? { excepted: s.excepted.map((e) => ({ rule: e.rule, file: e.file, by: e.by, reason: e.reason })) } : {}),
  };
}

function checkResult(r: GateResult): CheckResult {
  const security = securityOf(r);
  return { gate_id: r.gate_id, outcome: r.outcome, evidence_id: r.record?.evidence_id ?? "", evidence_digest: r.record?.content_hash ?? "", ...(r.record?.scope ? { scope: r.record.scope } : {}), ...(security ? { security } : {}) };
}

/**
 * Builds the certificate for an evaluation. `inputs_digest` covers the
 * subject, policy digest, every evidence record the verdict rests on and
 * the criteria; `certificate_id` is a ULID whose time is `certifiedAt` and
 * whose randomness is taken from the digest of the rest of the document.
 * Throws CertificateError if the result violates certificate.schema.yaml.
 */
export function buildCertificate(evaluation: Evaluation, ctx: CertificateContext): Certificate {
  const used = [...evaluation.required, ...evaluation.optional]
    .map((r) => r.record)
    .filter((r): r is EvidenceRecord => r !== undefined);
  const freshness = used.map((r) => Date.parse(r.finished_at) + (r.freshness_ttl_s ?? 0) * 1000);
  const verifiedAt = used.length > 0 ? new Date(Math.max(...used.map((r) => Date.parse(r.finished_at)))) : ctx.certifiedAt;
  const { equivalence, measurements } = extensions.certificateSections(used);
  const acceptance = evaluation.criteria.map((c) => ({ ac_id: c.ac_id, check: c.check, ...(c.check_ref !== undefined ? { check_ref: c.check_ref } : {}), ...(c.basis !== undefined && c.basis !== "gate" ? { basis: c.basis } : {}), outcome: c.outcome, ...(ctx.revealed?.includes(c.ac_id) ? { revealed: true as const } : {}) }));

  const body: Omit<Certificate, "certificate_id"> = {
    schema_version: protocolFor({ ...(equivalence ? { equivalence } : {}), ...(measurements ? { measurements } : {}) }),
    subject: {
      commit: ctx.subject.commit,
      tree: ctx.subject.tree,
      base: ctx.subject.base,
      repository: ctx.subject.repository ?? "",
    },
    policy: { ref: ctx.policy.ref, digest: ctx.policy.digest },
    checks: { required: evaluation.required.map(checkResult), optional: evaluation.optional.map(checkResult) },
    acceptance_criteria: acceptance,
    producer: { tool: "terafactory", version: ctx.producer.version, environment_id: ctx.producer.environment_id },
    verifier: { identity: ctx.verifier.identity, mode: ctx.verifier.mode },
    ...(evaluation.inspection ? { inspection: evaluation.inspection } : {}),
    ...(ctx.noProjectChecks ? { project_checks: "none_required" as const } : {}),
    ...(ctx.exceptions ? { exceptions: ctx.exceptions.map((e) => ({ exception_id: e.exception_id, gate_id: e.gate_id, fix: e.fix, granted_by: [...e.granted_by] as [string, ...string[]], digest: e.digest })) } : {}),
    ...(evaluation.controls ? { controls: evaluation.controls.map((c) => ({ ...c, evidence: c.evidence.map((e) => ({ ...e })), attestations: c.attestations.map((a) => ({ ...a })) })) } : {}),
    ...(equivalence ? { equivalence } : {}),
    ...(measurements ? { measurements } : {}),
    inputs_digest: canonicalDigest({
      subject: ctx.subject,
      policy_digest: ctx.policy.digest,
      evidence: used.map((r) => r.content_hash).sort(),
      acceptance_criteria: acceptance,
      // Bound only when present, so a certificate without an inspection digests as it always has.
      ...(evaluation.inspection ? { inspection: evaluation.inspection } : {}),
      ...(ctx.noProjectChecks ? { project_checks: "none_required" } : {}),
      ...(ctx.exceptions ? { exceptions: ctx.exceptions.map((e) => e.digest).sort() } : {}),
      // Coverage is sealed with the verdict (design §12.7); bound only when the policy has controls.
      ...(evaluation.controls ? { controls: evaluation.controls } : {}),
      // A legacy slice's equivalence is sealed with the verdict, bound only when its evidence holds a layer.
      ...(equivalence ? { equivalence } : {}),
      // A measurement on the legacy platform is sealed with the verdict, bound only when the evidence holds one.
      ...(measurements ? { measurements } : {}),
    }),
    timestamps: {
      verified_at: verifiedAt.toISOString(),
      certified_at: ctx.certifiedAt.toISOString(),
      ...(freshness.length > 0 ? { freshness_until: new Date(Math.min(...freshness)).toISOString() } : {}),
    },
    eligibility_ref: null,
    verdict: evaluation.decision.verdict,
    evidence_root: { digest: merkleRoot(used.map((r) => r.content_hash)) },
    ...(ctx.provenance ? { provenance: { completeness: ctx.provenance.completeness, record_digest: ctx.provenance.record_digest } } : {}),
  };
  const seed = createHash("sha256").update(canonicalJson(body)).digest();
  const certificate: Certificate = { ...body, certificate_id: newUlid({ now: () => ctx.certifiedAt.getTime(), random: () => seed.subarray(0, 10) }) };
  const check = contractValidator().check("certificate.schema.yaml", certificate);
  if (!check.ok) throw new CertificateError(`certificate violates certificate.schema.yaml: ${describeContractErrors(check.errors)}`);
  return certificate;
}

/** RFC 8785 canonical bytes — the form that is digested, signed and published. */
export function serializeCertificate(certificate: Certificate): string {
  return canonicalJson(certificate);
}

/** in-toto v1 statement whose predicate is the certificate (FR-CERT-03). Requires a full 40-hex commit. */
export function toInTotoStatement(certificate: Certificate): InTotoStatement {
  const statement: InTotoStatement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    predicateType: CERTIFICATE_PREDICATE_TYPE,
    subject: [{ name: certificate.subject.repository || "subject", digest: { sha1: certificate.subject.commit } }],
    predicate: certificate,
  };
  const check = contractValidator().check("attestation.schema.yaml", statement);
  if (!check.ok) throw new CertificateError(`in-toto statement violates attestation.schema.yaml: ${describeContractErrors(check.errors)}`);
  return statement;
}

/** Writes `<id>.json` and `<id>.intoto.json` under `.terafactory/certificates/<commit>/`, durably; returns both paths. */
export function writeCertificate(repoRoot: string, certificate: Certificate): { certificate: string; statement: string } {
  const dir = join(repoRoot, ".terafactory", "certificates", certificate.subject.commit);
  mkdirSync(dir, { recursive: true });
  const paths = { certificate: join(dir, `${certificate.certificate_id}.json`), statement: join(dir, `${certificate.certificate_id}.intoto.json`) };
  atomicWriteFileSync(paths.certificate, serializeCertificate(certificate), { durable: true });
  atomicWriteFileSync(paths.statement, canonicalJson(toInTotoStatement(certificate)), { durable: true });
  return paths;
}
