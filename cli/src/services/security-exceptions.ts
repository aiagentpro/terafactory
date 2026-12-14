// An Engineering Lead lets a security finding stand (ADR-117): a
// false positive, or a risk accepted. It is granted from the ticket whose
// scan found it, for that finding's fingerprint only, with a reason, and
// kept in the project's policy, so a change can never add one and a change
// to the code it is in voids it. Granting is a policy change: the ticket's
// Change policy recovery then checks it again.

import { readFileSync } from "node:fs";

import type { SecurityException } from "../config/config-loader.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { readFindingsReport } from "../evidence/security-findings.ts";

// What a reason may hold: a sentence or two, as the schema bounds it.
const MAX_REASON = 1000;
const SECURITY_GATE = /^security\.(sast|secrets|deps)$/;

export class SecurityExceptionError extends Error {
  constructor(readonly failure_mode: "security_exception.invalid" | "security_exception.not_found", message: string) {
    super(message);
    this.name = "SecurityExceptionError";
  }
}

/**
 * The exception for the finding `fingerprint` that `unitId`'s latest
 * `gateId` scan found and the change introduced, by `who`, with `reason`.
 * Throws when there is no such finding: an exception is never granted for
 * a finding no scan reported.
 */
export function exceptionFor(consumerRoot: string, unitId: string, gateId: string, fingerprint: string, reason: string, who: { readonly id: string }, now: Date = new Date()): SecurityException {
  if (!SECURITY_GATE.test(gateId)) throw new SecurityExceptionError("security_exception.invalid", `${gateId} is not a security gate`);
  const why = reason.trim();
  if (why === "" || why.length > MAX_REASON) throw new SecurityExceptionError("security_exception.invalid", `say why the finding may stand, in at most ${MAX_REASON} characters`);
  const store = new EvidenceStore({ repoRoot: consumerRoot });
  const latest = store.listForUnit(unitId).filter((r) => r.gate_id === gateId).sort((a, b) => (a.finished_at ?? "").localeCompare(b.finished_at ?? "")).at(-1);
  const artifact = latest?.artifacts?.find((a) => a.kind === "report");
  const blob = artifact ? store.blobPath(artifact.digest) : undefined;
  const report = blob ? readFindingsReport(readFileSync(blob, "utf8")) : null;
  const finding = report?.findings.find((f) => f.fingerprint === fingerprint && f.introduced !== false);
  if (!finding) throw new SecurityExceptionError("security_exception.not_found", `${unitId}'s last ${gateId} scan found no finding ${fingerprint} that its change introduced`);
  return { fingerprint, rule: `${finding.tool}/${finding.rule}`, file: finding.file, reason: why, by: who.id, at: now.toISOString() };
}
