// Certification service (W2-CERT-008, FR-CERT-01..03).
// The one path that turns a subject into a persisted certificate: resolve
// the subject and trusted policy from git, recompute the verdict from the
// evidence store, emit the canonical certificate and in-toto statement.
// Also the merge queue's CertifierPort (the only writer of `certified`).

import { notTriggered } from "../evidence/ci-path-filter.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import type { Certificate } from "../types/generated/certificate.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import type { CertificateVerdict } from "../types/generated/vocabulary.ts";
import { currentEnvironment, environmentFingerprint } from "../evidence/binding.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { redactText } from "../harness/redaction.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import type { CertifierPort, EvidenceSubject } from "../loop/merge-queue.ts";
import type { RunRegistry } from "../loop/run-registry.ts";
import { startPhase } from "../loop/phase-timing.ts";
import type { Writer } from "../loop/state-machine.ts";
import { buildCertificate, serializeCertificate, writeCertificate } from "./certificate.ts";
import { evaluate, type CertifySubject, type Evaluation, type InspectionInput } from "./certifier.ts";
import { assuranceLabel, determineVerifierMode } from "./label.ts";
import { readTrustedKeyring, signCertificate } from "./sign.ts";
import type { InForce } from "./exception.ts";
import { resolveTrustedPolicy, type TrustedPolicy } from "./policy-ref.ts";
import { attestationsFor } from "./attestation.ts";
import type { PackControl } from "./controls.ts";
import type { ControlAttestation } from "../types/generated/control-attestation.ts";

// Local git plumbing on an existing clone; 30s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;

export const CERTIFIER_WRITER: Writer = { kind: "system", component: "certifier" };

export class SubjectResolutionError extends Error {
  readonly failure_mode = "certify.subject_unresolvable";
  constructor(message: string) {
    super(message);
    this.name = "SubjectResolutionError";
  }
}

/** A unit's acceptance criteria; empty means the unit maps none, which `certify.criteria_missing` decides. */
export type Criteria = readonly Pick<AcceptanceCriterion, "ac_id" | "priority" | "check" | "check_ref">[];

export interface CertifyOptions {
  readonly repoRoot: string;
  readonly policyRef?: string;
  /** A repository with no remote (one kept on the platform) trusts this local branch, as the loop's own read of the policy does. */
  readonly localBaseBranch?: string;
  /** What is required while the policy requires nothing (ADR-112), from terafactory's own rule, never the change. */
  readonly proofGates?: readonly string[];
  readonly criteria?: Criteria;
  readonly verifierIdentity: string;
  /** The run asserts a clean checkout on another runner; honoured only if the evidence agrees (label.ts). */
  readonly declaredIndependent?: boolean;
  /** The certified attempt's session provenance, bound into the certificate (FR-PROV-01). */
  readonly provenance?: { readonly completeness: "complete" | "partial" | "unknown"; readonly record_digest: string };
  /** For `certify --subject`: the provenance of the resolved subject, e.g. a PR made outside the loop. */
  readonly provenanceOf?: (subject: CertifySubject) => { readonly completeness: "complete" | "partial" | "unknown"; readonly record_digest: string } | undefined;
  /** The builder's and inspector's sessions and any claimed independence; the certifier recomputes it. */
  readonly inspection?: InspectionInput;
  /** Criteria whose hidden test the builder was shown (ADR-097). */
  readonly revealed?: readonly string[];
  /** For `certify --subject`: the inspection of the resolved subject, e.g. from the loop's records. */
  readonly inspectionOf?: (subject: CertifySubject) => InspectionInput | undefined;
  /** The certified attempt ran on another model or effort than policy asked for. */
  readonly modelNotAsAsked?: { readonly asked: string; readonly ran: string };
  /** Baseline exceptions in force for the subject (ADR-069 D3): listed on the certificate, never read by the verdict. */
  readonly exceptions?: readonly InForce[];
  /** environment_id of this certifier; defaults to the current host's fingerprint. */
  readonly environmentId?: string;
  readonly now?: () => Date;
}

export interface CertifyResult {
  readonly certificate: Certificate;
  readonly evaluation: Evaluation;
  readonly policy: TrustedPolicy;
  readonly paths: { readonly certificate: string; readonly statement: string };
}

/**
 * Certifies `subject` (already resolved) under the trusted policy and
 * persists the certificate. Throws PolicyResolutionError, CertificateError
 * or an evidence/IO error; never returns a certificate it did not write.
 */
export async function certifyResolved(subject: CertifySubject, opts: CertifyOptions): Promise<CertifyResult> {
  return certifyUnder(subject, await trustedPolicy(opts), opts);
}

function trustedPolicy(opts: CertifyOptions): Promise<TrustedPolicy> {
  return resolveTrustedPolicy({ repoRoot: opts.repoRoot, ...(opts.policyRef ? { policyRef: opts.policyRef } : {}), ...(opts.localBaseBranch ? { localBaseBranch: opts.localBaseBranch } : {}) });
}

async function certifyUnder(subject: CertifySubject, policy: TrustedPolicy, opts: CertifyOptions): Promise<CertifyResult> {
  const now = (opts.now ?? (() => new Date()))();
  const { signing, certify, evidence: evidenceConfig } = policy.config;
  const store = new EvidenceStore({ repoRoot: opts.repoRoot, commitCopy: evidenceConfig.commit });
  // While the policy requires nothing, a change is held to the inspector's proofs and the integrity check (ADR-112).
  const required = certify.required_gates.length === 0 && opts.proofGates && opts.proofGates.length > 0 ? { ...certify, required_gates: [...opts.proofGates] } : certify;
  const evaluation = evaluate({
    store,
    subject,
    policy: { ref: policy.ref, digest: policy.digest, certify: required },
    ...(opts.criteria ? { criteria: opts.criteria } : {}),
    criteriaMissing: opts.criteria !== undefined && opts.criteria.length === 0 && certify.criteria_missing === "fail",
    now,
    unsignedRefused: certify.refuse_unsigned && signing.provider === "none",
    ...(opts.inspection ? { inspection: opts.inspection } : {}),
    ...(opts.modelNotAsAsked ? { modelNotAsAsked: opts.modelNotAsAsked } : {}),
    ...controlsInput(opts.repoRoot, policy, subject),
    ...notApplicableInput(opts.repoRoot, certify.required_gates, subject, policy.config.project.default_base),
  });
  const environmentId = opts.environmentId ?? environmentFingerprint(currentEnvironment());
  const evidence = [...evaluation.required, ...evaluation.optional].flatMap((r) => (r.record ? [r.record] : []));
  const mode = determineVerifierMode({ declaredIndependent: opts.declaredIndependent ?? false, certifierEnvironmentId: environmentId, evidence });
  const unsigned = buildCertificate(evaluation, {
    subject,
    policy: { ref: policy.ref, digest: policy.digest },
    producer: { version: terafactoryVersion(), environment_id: environmentId },
    verifier: { identity: redactText(opts.verifierIdentity), mode },
    certifiedAt: now,
    ...(certify.required_gates.length === 0 ? { noProjectChecks: true } : {}),
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
    ...(opts.exceptions && opts.exceptions.length > 0 ? { exceptions: opts.exceptions } : {}),
    ...(opts.revealed && opts.revealed.length > 0 ? { revealed: opts.revealed } : {}),
  });
  // The keyring comes from the trusted commit, so a change cannot sign with a key it added.
  const keyring = signing.provider === "none" ? undefined : readTrustedKeyring(opts.repoRoot, policy.commit, signing.keyring);
  let certificate: Certificate;
  try {
    certificate = await signCertificate(unsigned, { repoRoot: opts.repoRoot, provider: signing.provider, ...(keyring ? { keyringPath: keyring.path } : {}) });
  } finally {
    keyring?.cleanup();
  }
  const paths = writeCertificate(opts.repoRoot, certificate);
  return { certificate, evaluation, policy, paths };
}

/** `terafactory certify --subject <ref>`: resolves commit, tree and base (merge-base with the trusted policy commit) from git. */
export async function certifySubject(subjectRef: string, opts: CertifyOptions): Promise<CertifyResult> {
  const commit = git(opts.repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${subjectRef}^{commit}`]);
  if (!commit) throw new SubjectResolutionError(`subject ${subjectRef} does not resolve to a commit`);
  const tree = git(opts.repoRoot, ["rev-parse", "--verify", "--quiet", `${commit}^{tree}`])!;
  const policy = await trustedPolicy(opts);
  const base = git(opts.repoRoot, ["merge-base", commit, policy.commit]);
  if (!base) throw new SubjectResolutionError(`subject ${commit} shares no history with the trusted policy commit ${policy.commit}`);
  const repository = repositoryName(opts.repoRoot);
  const subject = { commit, tree, base, ...(repository ? { repository } : {}) };
  const provenance = opts.provenance ?? opts.provenanceOf?.(subject);
  const inspection = opts.inspection ?? opts.inspectionOf?.(subject);
  return certifyUnder(subject, policy, { ...opts, ...(provenance ? { provenance } : {}), ...(inspection ? { inspection } : {}) });
}

export interface CertifierPortOptions extends Omit<CertifyOptions, "criteria"> {
  readonly registry: RunRegistry;
  /** The unit's acceptance criteria as recorded at dispatch (loop/traceability.ts criteriaForTicket); `[]` when it maps none. */
  readonly criteriaFor?: (unitId: string) => Criteria | undefined;
  /** The provenance of the unit's attempt being certified, e.g. loop/verify.ts from the run directory. */
  readonly provenanceFor?: (unitId: string) => CertifyOptions["provenance"] | undefined;
  /** The unit's builder and inspector sessions from their provenance records. */
  readonly inspectionFor?: (unitId: string) => InspectionInput | undefined;
  /** Whether the unit's certified attempt ran on another model or effort than policy asked for. */
  readonly modelCheckFor?: (unitId: string) => { readonly asked: string; readonly ran: string } | undefined;
  /** The unit's baseline exceptions in force now. */
  readonly exceptionsFor?: () => readonly InForce[];
  /** The unit's criteria whose hidden test its builder was shown (ADR-097). */
  readonly revealedFor?: (unitId: string) => readonly string[];
  /** Called with every certificate the port writes, e.g. to publish it as the `terafactory/certify` status. */
  readonly onCertificate?: (certificate: Certificate) => Promise<void>;
}

/**
 * The merge queue's certifier (loop/merge-queue.ts CertifierPort). The
 * evidence the queue passes is ignored on purpose: the verdict is
 * recomputed from the persisted store (FR-CERT-01). Records
 * `certify.decided` and, on CERTIFIED, takes the unit's
 * `verifying → certified` edge as the certifier.
 */
export function createCertifierPort(opts: CertifierPortOptions): CertifierPort {
  return {
    async certify(unitId: string, subject: EvidenceSubject, _evidence: readonly EvidenceRecord[]): Promise<CertificateVerdict> {
      // Deciding, signing and publishing the certificate, timed on the floor; a certifier that throws is timed too.
      const certifyTimed = startPhase(opts.registry, unitId, "certify", CERTIFIER_WRITER);
      try {
        return await decide(unitId, subject);
      } finally {
        certifyTimed();
      }
    },
  };

  async function decide(unitId: string, subject: EvidenceSubject): Promise<CertificateVerdict> {
    const criteria = opts.criteriaFor?.(unitId);
    const provenance = opts.provenanceFor?.(unitId);
    const inspection = opts.inspectionFor?.(unitId);
    const modelNotAsAsked = opts.modelCheckFor?.(unitId);
    const exceptions = opts.exceptionsFor?.();
    const revealed = opts.revealedFor?.(unitId);
    const repository = repositoryName(opts.repoRoot);
    // The factory certifying its own units is self-certification by construction.
    const result = await certifyResolved({ ...subject, ...(repository ? { repository } : {}) }, { ...opts, declaredIndependent: false, ...(criteria ? { criteria } : {}), ...(provenance ? { provenance } : {}), ...(inspection ? { inspection } : {}), ...(modelNotAsAsked ? { modelNotAsAsked } : {}), ...(exceptions ? { exceptions } : {}), ...(revealed && revealed.length > 0 ? { revealed } : {}) });
    const { verdict, certificate_id, verifier } = result.certificate;
    const certificate_digest = `sha256:${createHash("sha256").update(serializeCertificate(result.certificate)).digest("hex")}`;
    opts.registry.recordUnitEvent(unitId, "certify.decided", {
      verdict, certificate_id, self_certified: verifier.mode === "self_certified", certificate_digest, signed: result.certificate.signature !== undefined,
      assurance: assuranceLabel(result.certificate), ...(result.certificate.inspection ? { independence: result.certificate.inspection.independence } : {}),
      // Why, on record for the timeline and the end-of-run report.
      reasons: result.evaluation.decision.reasons.map((r) => ({ ...r })),
    }, CERTIFIER_WRITER);
    if (verdict === "CERTIFIED") opts.registry.transitionUnit(unitId, "certified", CERTIFIER_WRITER);
    await opts.onCertificate?.(result.certificate);
    return verdict;
  }
}

// origin's URL without credentials; absent when there is no origin.
function repositoryName(repoRoot: string): string | undefined {
  const url = git(repoRoot, ["remote", "get-url", "origin"]);
  if (!url) return undefined;
  return redactText(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1"));
}

function git(cwd: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0 || result.error) return undefined;
  return result.stdout.trim() || undefined;
}

/**
 * The policy's pack controls, the attestations bound to `subject` and, when
 * a control is scoped, the files the change touched from its base (
 * ADR-075); nothing when no pack declares a control. A diff git cannot give
 * leaves the files unknown, so scoped controls apply.
 */
export function controlsInput(repoRoot: string, policy: Pick<TrustedPolicy, "config">, subject: Pick<CertifySubject, "commit" | "tree" | "base">): { readonly controls?: readonly PackControl[]; readonly attestations?: readonly ControlAttestation[]; readonly changedFiles?: readonly string[] } {
  const controls = (policy.config.packs ?? []).flatMap((p) => p.controls);
  if (controls.length === 0) return {};
  const changed = controls.some((c) => c.scope) && subject.base ? changedFiles(repoRoot, subject.base, subject.commit) : undefined;
  return { controls, attestations: attestationsFor(repoRoot, subject), ...(changed ? { changedFiles: changed } : {}) };
}

/** The required CI gates the change's files do not start, from the repository's own workflows; nothing when the diff is unknown. */
export function notApplicableInput(repoRoot: string, required: readonly string[], subject: Pick<CertifySubject, "commit" | "base">, baseBranch?: string): { readonly notApplicableGates?: readonly string[] } {
  if (!subject.base) return {};
  const none = notTriggered(repoRoot, required, changedFiles(repoRoot, subject.base, subject.commit), baseBranch);
  return none.length > 0 ? { notApplicableGates: none } : {};
}

function changedFiles(repoRoot: string, base: string, commit: string): string[] | undefined {
  const result = spawnSync("git", ["diff", "--name-only", base, commit], { cwd: repoRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (result.status !== 0 || result.error) return undefined;
  return result.stdout.split("\n").filter(Boolean);
}
