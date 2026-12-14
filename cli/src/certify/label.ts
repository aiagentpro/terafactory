// Verifier-mode and inspection labelling (W2-CERT-009, FR-CERT-04,
// design.md §9.6, §9.12). Both are decided once, fail-closed toward
// self-certified, and every surface that shows a certificate (CLI, Check
// Run, floor, export) renders it through these functions so the label is
// identical everywhere.

import type { Certificate } from "../types/generated/certificate.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { VerifierMode } from "../types/generated/vocabulary.ts";

const LABELS: Readonly<Record<VerifierMode, string>> = {
  self_certified: "self-certified",
  independent: "independently verified",
};

export interface ModeInput {
  /** The run asserts a clean checkout on a runner other than the one that produced the evidence (e.g. the GitHub Action). */
  readonly declaredIndependent: boolean;
  /** environment_id of the certifier's own host. */
  readonly certifierEnvironmentId: string;
  /** The records the verdict rests on. */
  readonly evidence: readonly Pick<EvidenceRecord, "producer">[];
}

/**
 * `independent` only when declared and the certifier's environment is not
 * the environment of any evidence it certifies; otherwise
 * `self_certified`. A claim of independence the evidence contradicts is
 * never honoured.
 */
export function determineVerifierMode(input: ModeInput): VerifierMode {
  if (!input.declaredIndependent) return "self_certified";
  const sameHost = input.evidence.some((r) => r.producer.environment_id === input.certifierEnvironmentId);
  return sameHost ? "self_certified" : "independent";
}

export function verifierLabel(mode: VerifierMode): string {
  return LABELS[mode];
}

export type Independence = NonNullable<Certificate["inspection"]>["independence"];
export type SessionIdentity = NonNullable<NonNullable<Certificate["inspection"]>["builder"]>;

// The vendor behind an agent that runs one vendor's models; an agent that runs any vendor's (cline, opencode) has none here.
const AGENT_VENDOR: Readonly<Record<string, string>> = { "claude-code": "anthropic", codex: "openai", "kimi-code": "moonshot", dsh: "deepseek" };
const RANK: Readonly<Record<Independence, number>> = { none: 0, different_session: 1, different_vendor: 2 };

/** The model vendor behind `agent`, when it runs only one vendor's models. */
export const agentVendor = (agent: string): string | undefined => AGENT_VENDOR[agent];
const vendorOf = (s: SessionIdentity): string | undefined => s.provider ?? agentVendor(s.agent);

/**
 * How independent the inspection was, from the two sessions' own records:
 * `different_vendor` when their model vendors differ, `different_session`
 * when only their session ids do, else `none`. `none` too when either
 * session is unknown or the holdout evidence was not the inspector's.
 */
export function determineIndependence(i: { readonly builder?: SessionIdentity | null; readonly inspector?: SessionIdentity | null; readonly holdout?: Pick<EvidenceRecord, "station"> }): Independence {
  if (!i.builder || !i.inspector || i.holdout?.station !== "inspector") return "none";
  const [b, n] = [vendorOf(i.builder), vendorOf(i.inspector)];
  if (b !== undefined && n !== undefined && b !== n) return "different_vendor";
  return i.builder.session_id !== undefined && i.inspector.session_id !== undefined && i.builder.session_id !== i.inspector.session_id ? "different_session" : "none";
}

/** A claimed independence the recomputed one does not reach; such a claim fails closed. */
export function claimContradicted(claimed: Independence, recomputed: Independence): boolean {
  return RANK[claimed] > RANK[recomputed];
}

/** Independently inspected: a separate session's holdout tests passed on this subject. */
export function independentlyInspected(c: Pick<Certificate, "inspection">): boolean {
  return c.inspection !== undefined && c.inspection.independence !== "none" && c.inspection.holdout_outcome === "PASS" && c.inspection.inspector !== undefined;
}

/**
 * Who checked the work, as every surface says it: `independently inspected
 * by <agent>` for another vendor, `inspected in a separate session by
 * <agent>` for the builder's own agent in a session that never saw the
 * build, else the verifier label.
 */
export function assuranceLabel(c: Pick<Certificate, "verifier" | "inspection">): string {
  if (!independentlyInspected(c)) return verifierLabel(c.verifier.mode);
  const agent = c.inspection!.inspector!.agent;
  return c.inspection!.independence === "different_vendor" ? `independently inspected by ${agent}` : `inspected in a separate session by ${agent}`;
}

/** The one-line headline every surface shows, e.g. `CERTIFIED · self-certified by ci@runner · independently inspected by codex` (`· unsigned` when unsigned). */
export function certificateHeadline(certificate: Pick<Certificate, "verdict" | "verifier" | "signature" | "inspection">): string {
  // Say which key signed it, so a reader on the PR sees "signed" and not merely the absence of "unsigned".
  const seal = certificate.signature ? ` · signed (${certificate.signature.key_id})` : " · unsigned";
  const inspected = independentlyInspected(certificate) ? ` · ${assuranceLabel(certificate)}` : "";
  return `${certificate.verdict} · ${verifierLabel(certificate.verifier.mode)} by ${certificate.verifier.identity}${inspected}${seal}`;
}
