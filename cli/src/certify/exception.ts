// Baseline exceptions (ADR-069). A unit halted baseline_failing on
// a required check C, whose every failure the base shows too, may be merged
// by a person past C while the fix for C is open. Granting one is recorded
// as a certify.exception_granted event bound to the subject, the base, both
// runs' evidence and the policy; it never changes the verdict, which is
// never CERTIFIED. An exception is in force only while everything it was
// granted for still holds (D5): anything else is refused, fail-closed.

import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { recoverUnit } from "../loop/recovery.ts";
import { RunRegistry } from "../loop/run-registry.ts";
import { sanitizeWorkspaceKey } from "../loop/workspace.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { ControlError } from "../services/control.ts";
import { openFixes } from "../services/file-fix.ts";
import type { PayloadCertifyExceptionGranted } from "../types/generated/events/certify-exception-granted.ts";
import type { PayloadGateComparedWithBase } from "../types/generated/events/gate-compared-with-base.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// Failures kept on a comparison: enough to read, bounded like the schema.
const MAX_FAILURES = 50;
const MAX_FAILURE_CHARS = 500;

export type Subject = PayloadGateComparedWithBase["subject"];

/** An exception in force, as the certificate lists it. */
export interface InForce {
  readonly exception_id: string;
  readonly gate_id: string;
  readonly fix: string;
  readonly granted_by: readonly string[];
  readonly digest: string;
}

export interface ExceptionPolicy {
  readonly defaultBranch: string;
  /** The trusted policy's digest now; the exception is bound to it. */
  readonly policyDigest: string;
  readonly twoPerson: boolean;
  /** How long an exception lasts: the policy's evidence freshness window (certify.freshness_ttl_s). */
  readonly freshnessTtlS: number;
  readonly now?: () => Date;
}

export interface Granted {
  readonly exception_id: string;
  readonly gate_id: string;
  readonly fix: string;
  readonly effective: boolean;
}

/** A comparison's payload, from the failures both runs show and digests of each run's evidence. */
export function comparison(gate: string, subject: Subject, failures: readonly string[] | undefined, unitEvidence: unknown, baseEvidence: unknown): PayloadGateComparedWithBase {
  return {
    gate_id: gate, subject, detailed: failures !== undefined && failures.length > 0,
    failures: (failures ?? []).slice(0, MAX_FAILURES).map((f) => f.slice(0, MAX_FAILURE_CHARS)),
    unit_evidence_digest: canonicalDigest({ gate, subject, evidence: unitEvidence }),
    base_evidence_digest: canonicalDigest({ gate, base: subject.base, evidence: baseEvidence }),
  };
}

const withoutDigest = (g: PayloadCertifyExceptionGranted): Omit<PayloadCertifyExceptionGranted, "digest"> =>
  Object.fromEntries(Object.entries(g).filter(([k]) => k !== "digest")) as Omit<PayloadCertifyExceptionGranted, "digest">;

/** What an exception is bound to, for one unit: the same for both grants of it. */
function exceptionId(unitId: string, c: PayloadGateComparedWithBase, policyDigest: string, fix: string): string {
  return canonicalDigest({ unit_id: unitId, gate_id: c.gate_id, subject: c.subject, policy_digest: policyDigest, unit_evidence_digest: c.unit_evidence_digest, base_evidence_digest: c.base_evidence_digest, fix });
}

const payloadsOf = <T>(events: readonly EventEnvelope[], unitId: string, type: string): T[] =>
  events.filter((e) => e.unit_id === unitId && e.type === type).map((e) => e.payload as unknown as T);

/** The latest comparison of `gate` for the unit. */
function lastComparison(events: readonly EventEnvelope[], unitId: string, gate: string): PayloadGateComparedWithBase | undefined {
  return payloadsOf<PayloadGateComparedWithBase>(events, unitId, "gate.compared_with_base").filter((c) => c.gate_id === gate).at(-1);
}

const sameSubject = (a: Subject, b: Subject): boolean => a.commit === b.commit && a.tree === b.tree && a.base === b.base;

/**
 * Why the exception is not in force for `subject` now, or null when it is
 * (D5): its record must be as it was written, and the subject, the policy,
 * both runs' evidence and its fix must be as they were when it was granted.
 */
export function whyVoid(g: PayloadCertifyExceptionGranted, unitId: string, q: { readonly subject: Subject; readonly policyDigest: string; readonly comparison: PayloadGateComparedWithBase | undefined; readonly openFix: string | undefined; readonly now: Date }): string | null {
  if (g.digest !== canonicalDigest(withoutDigest(g))) return "its record was changed after it was granted";
  const c = q.comparison;
  if (!c || g.exception_id !== exceptionId(unitId, c, g.policy_digest, g.fix)) return `${g.gate_id} was compared again and does not fail as it did when the exception was granted`;
  if (!sameSubject(g.subject, q.subject)) return `the change is no longer ${g.subject.commit.slice(0, 7)} on base ${g.subject.base.slice(0, 7)}`;
  if (g.policy_digest !== q.policyDigest) return "the policy changed since it was granted";
  if (Date.parse(g.expires_at) < q.now.getTime()) return `it expired at ${g.expires_at}`;
  if (q.openFix !== g.fix) return `its fix ${g.fix} is no longer open: ${g.gate_id} must pass now`;
  return null;
}

/**
 * The unit's exceptions in force for `subject`, by gate, and why each other
 * effective grant is void. Only the latest effective grant per gate counts.
 */
export function exceptionsInForce(consumerRoot: string, unitId: string, q: { readonly subject: Subject; readonly policyDigest: string; readonly defaultBranch: string; readonly now?: Date }): { readonly inForce: ReadonlyMap<string, InForce>; readonly void: ReadonlyMap<string, string> } {
  const events = loadFactoryEvents(consumerRoot);
  const fixes = openFixes(consumerRoot, q.defaultBranch);
  const latest = new Map<string, PayloadCertifyExceptionGranted>();
  for (const g of payloadsOf<PayloadCertifyExceptionGranted>(events, unitId, "certify.exception_granted")) if (g.effective) latest.set(g.gate_id, g);
  const inForce = new Map<string, InForce>();
  const voided = new Map<string, string>();
  for (const [gate, g] of latest) {
    const why = whyVoid(g, unitId, { subject: q.subject, policyDigest: q.policyDigest, comparison: lastComparison(events, unitId, gate), openFix: fixes.get(gate), now: q.now ?? new Date() });
    if (why === null) inForce.set(gate, { exception_id: g.exception_id, gate_id: gate, fix: g.fix, granted_by: [...g.granted_by], digest: g.digest });
    else voided.set(gate, why);
  }
  return { inForce, void: voided };
}

/** Whether every gate is one the unit has an exception in force for. */
export function allExcepted(gates: readonly string[], inForce: ReadonlyMap<string, InForce>): boolean {
  return gates.length > 0 && gates.every((g) => inForce.has(g));
}

/** The head of the unit's branch here, or on origin when only pushed; null when neither exists. */
export function unitHead(consumerRoot: string, unitId: string): string | null {
  const branch = `tera/${sanitizeWorkspaceKey(unitId)}`;
  for (const ref of [branch, `origin/${branch}`]) {
    const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: consumerRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (r.status === 0) return r.stdout.trim();
  }
  return null;
}

/**
 * Grants a baseline exception for the check that halted `unitId`
 * baseline_failing (ADR-069). Offered only while a fix for the check is
 * open (D1) and when the comparison with the base had each failure to
 * compare and found none of the change's own (D2). Under two_person the
 * first grant waits for a second, different person's. Once effective, the
 * unit is resumed: its commit is checked again, published, and waits for a
 * person to merge it. Throws ControlError naming why it is refused.
 */
export function grantExceptionNow(consumerRoot: string, who: Identity, unitId: string, policy: ExceptionPolicy): Granted {
  const events = loadFactoryEvents(consumerRoot);
  const unit = projectFactoryState(events, { now: new Date() }).units[unitId];
  if (!unit) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  const gate = unit.halt?.gate ?? null;
  if (unit.state !== "halted" || unit.halt?.halt_code !== "baseline_failing" || gate === null) {
    throw new ControlError(`${unitId} is not stopped on a check the default branch fails; an exception is only for a unit halted baseline_failing`, "control.not_baseline_failing");
  }
  const fix = openFixes(consumerRoot, policy.defaultBranch).get(gate);
  if (fix === undefined) throw new ControlError(`No fix is open for ${gate} on ${policy.defaultBranch}. File a fix first: an exception is granted only while someone owns making ${gate} pass.`, "control.exception_not_offered");
  const c = lastComparison(events, unitId, gate);
  if (!c || !c.detailed) throw new ControlError(`${gate} could be compared with the base only as a whole check, so nothing proves none of its failures is the change's own; no exception can be granted.`, "control.exception_not_offered");
  const head = unitHead(consumerRoot, unitId);
  if (head !== null && head !== c.subject.commit) throw new ControlError(`${unitId}'s branch moved since ${gate} was compared with the base; it must be checked again first.`, "control.exception_not_offered");

  const id = exceptionId(unitId, c, policy.policyDigest, fix);
  const earlier = payloadsOf<PayloadCertifyExceptionGranted>(events, unitId, "certify.exception_granted").filter((g) => g.exception_id === id);
  if (earlier.some((g) => g.effective)) throw new ControlError(`An exception for ${gate} on this change is already in force.`, "control.exception_not_offered");
  const pending = earlier.at(-1);
  if (pending?.granted_by.includes(who.id)) throw new ControlError(`${who.id} already granted this exception; policy needs a second, different person (certify.exceptions.two_person).`, "control.same_person");
  const now = (policy.now ?? (() => new Date()))();
  const grantedBy = (pending ? [pending.granted_by[0], who.id] : [who.id]) as PayloadCertifyExceptionGranted["granted_by"];
  const effective = !policy.twoPerson || pending !== undefined;
  const body: Omit<PayloadCertifyExceptionGranted, "digest"> = {
    exception_id: id, gate_id: gate, subject: c.subject, policy_digest: policy.policyDigest,
    unit_evidence_digest: c.unit_evidence_digest, base_evidence_digest: c.base_evidence_digest, fix,
    granted_by: grantedBy, effective, expires_at: new Date(now.getTime() + policy.freshnessTtlS * 1000).toISOString(),
  };
  const registry = RunRegistry.resume(join(runtimeDir(consumerRoot), "runs", unit.run_id));
  registry.recordUnitEvent(unitId, "certify.exception_granted", { ...body, digest: canonicalDigest(body) }, { kind: "operator", component: who.id });
  // Effective: the unit goes on, its commit checked again and published, and waits for a person to merge it.
  const outcome = effective ? recoverUnit(registry, unitId, "resume", { haltCode: "baseline_failing", exceptionGranted: true }).effect : "waiting for a second person";
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: "grant_exception", target: `${unitId}:${gate}`, outcome: `${effective ? "granted" : "first of two grants"} for ${gate} while ${fix} is open; ${outcome}` });
  return { exception_id: id, gate_id: gate, fix, effective };
}
