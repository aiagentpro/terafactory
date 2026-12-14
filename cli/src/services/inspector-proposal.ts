// Independent inspection by default (FR-INSPECT-01, ADR-065): the
// inspector is most useful when it cannot share the builder's blind spots,
// so Settings proposes one from another model vendor when one is ready, and
// says which independence the certificate will record. Nothing is turned on
// without the person's choice.

import { agentVendor } from "../certify/label.ts";
import { candidateAgent } from "../routing/candidate.ts";

export type ProposedIndependence = "different_vendor" | "different_session";

export interface InspectorProposal {
  readonly harness: string;
  readonly independence: ProposedIndependence;
}

/** The agents that may build: the one chosen, routing's candidates under `auto`, none under `none`. */
export function buildersOf(harness: string, candidates: readonly string[]): string[] {
  return harness === "auto" ? candidates.map(candidateAgent) : harness === "none" ? [] : [harness];
}

/**
 * The independence a certificate records for this pair (label.ts
 * determineIndependence): `different_vendor` only when every agent that may
 * build is from a known vendor other than the inspector's; otherwise the
 * inspector's own session is what makes it independent.
 */
export function expectedIndependence(builders: readonly string[], inspector: string): ProposedIndependence {
  const vendor = agentVendor(inspector);
  return vendor !== undefined && builders.length > 0 && builders.every((b) => agentVendor(b) !== undefined && agentVendor(b) !== vendor) ? "different_vendor" : "different_session";
}

/**
 * The inspector to propose: the first ready agent from another vendor than
 * every agent that may build, else a second session of a ready builder
 * agent; null when no agent is ready.
 */
export function proposeInspector(builders: readonly string[], ready: readonly string[]): InspectorProposal | null {
  const other = ready.find((a) => expectedIndependence(builders, a) === "different_vendor");
  if (other) return { harness: other, independence: "different_vendor" };
  const same = builders.find((b) => ready.includes(b)) ?? ready[0];
  return same ? { harness: same, independence: "different_session" } : null;
}
