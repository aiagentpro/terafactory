// Signing a pack control's rule on the floor (ADR-040, design.md §12.7): a person whose membership holds the role the control names
// attests the rule for the revision the unit was last certified on. Once
// every sign-off its unproven controls need is bound, a unit held
// not_certified for them resumes: its commit is checked again and
// certified with no agent asked, since no agent can sign for a person.

import { join } from "node:path";

import { attestationsFor, recordAttestation, AttestationError } from "../certify/attestation.ts";
import { unitHead } from "../certify/exception.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { recoverUnit } from "../loop/recovery.ts";
import { RunRegistry } from "../loop/run-registry.ts";
import type { LoadedPack } from "../packs/load.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { ControlAttestation } from "../types/generated/control-attestation.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import { ControlError } from "./control.ts";
import { confirmDraftsFor } from "../packs/documents.ts";

export interface Signed {
  readonly attestation: ControlAttestation;
  /** The unit resumed, or the sign-offs it still waits for. */
  readonly outcome: string;
}

/** The sign-off rules the unit's last decision still needs: those of the controls it named not proven. */
function stillNeeded(packs: readonly LoadedPack[], notProven: readonly string[], signed: readonly ControlAttestation[]): { rule_id: string; role: string }[] {
  const rules = packs.flatMap((p) => p.controls).filter((c) => notProven.includes(c.control_id)).flatMap((c) => c.proven_by.attestations ?? []);
  const missing = rules.filter((r) => !signed.some((a) => a.rule_id === r.rule_id && a.role === r.role));
  return missing.filter((r, i) => missing.findIndex((o) => o.rule_id === r.rule_id && o.role === r.role) === i);
}

/** The controls the unit's last certifier decision named not proven. */
function notProvenOf(events: readonly EventEnvelope[], unitId: string): string[] {
  const decided = events.filter((e) => e.unit_id === unitId && e.type === "certify.decided").at(-1)?.payload as { reasons?: { kind: string; control_id?: string }[] } | undefined;
  return (decided?.reasons ?? []).filter((r) => r.kind === "control_not_proven").map((r) => r.control_id!);
}

/** The latest checked revision of a unit, the one a sign-off binds to; undefined before any check ran. */
function lastChecked(consumerRoot: string, unitId: string, records?: readonly EvidenceRecord[]): ControlAttestation["subject"] | undefined {
  const latest = (records ? records.filter((r) => r.unit_id === unitId) : new EvidenceStore({ repoRoot: consumerRoot }).listForUnit(unitId)).sort((a, b) => a.finished_at.localeCompare(b.finished_at)).at(-1);
  return latest ? { commit: latest.subject.commit, tree: latest.subject.tree } : undefined;
}

/**
 * The units held not_certified for sign-offs, each with the roles it still
 * waits for. A person holding one of those roles may see that unit
 * and sign it without seeing any other.
 */
export function awaitingSignOff(consumerRoot: string, packs: readonly LoadedPack[], now: () => Date = () => new Date()): ReadonlyMap<string, readonly string[]> {
  return new Map([...awaitingApproval(consumerRoot, packs, now)].map(([unitId, w]) => [unitId, w.roles]));
}

/** A unit held for sign-offs: the roles it waits for, the controls, since when, and whether a signature is all it lacks. */
export interface AwaitingApproval {
  readonly roles: readonly string[];
  readonly controls: readonly { readonly control_id: string; readonly title: string; readonly rule_id: string; readonly role: string }[];
  /** When it was held. */
  readonly since: string;
  /** Every other check passed: once signed it is certified, so it is waiting for approval, not stopped. */
  readonly only_sign_offs: boolean;
}

/**
 * The units held not_certified for sign-offs, under `packs`: each with the roles and rules still unsigned for its last
 * checked revision, and whether those are all that stops it.
 */
export function awaitingApproval(consumerRoot: string, packs: readonly LoadedPack[], now: () => Date = () => new Date()): ReadonlyMap<string, AwaitingApproval> {
  const events = loadFactoryEvents(consumerRoot);
  const units = projectFactoryState(events, { now: now() }).units;
  const waiting = new Map<string, AwaitingApproval>();
  // Listed once for every held unit, not once per unit.
  let records: EvidenceRecord[] | undefined;
  for (const [unitId, u] of Object.entries(units)) {
    if (u.state !== "halted" || u.halt?.halt_code !== "not_certified") continue;
    const notProven = notProvenOf(events, unitId);
    const subject = notProven.length > 0 ? lastChecked(consumerRoot, unitId, (records ??= new EvidenceStore({ repoRoot: consumerRoot }).listValid())) : undefined;
    if (!subject) continue;
    const missing = stillNeeded(packs, notProven, attestationsFor(consumerRoot, subject));
    if (missing.length === 0) continue;
    const controls = packs.flatMap((p) => p.controls).filter((c) => notProven.includes(c.control_id));
    const reasons = ((events.filter((e) => e.unit_id === unitId && e.type === "certify.decided").at(-1)?.payload as { reasons?: { kind: string }[] } | undefined)?.reasons ?? []);
    // Held for nothing else: every reason is an unproven control, and every check those controls name passed.
    const only = reasons.every((r) => r.kind === "control_not_proven") && controls.every((c) => (c.proven_by.checks ?? []).every((g) => u.gates?.[g]?.outcome === "PASS"));
    waiting.set(unitId, {
      roles: [...new Set(missing.map((r) => r.role))],
      controls: controls.flatMap((c) => (c.proven_by.attestations ?? []).filter((a) => missing.some((m) => m.rule_id === a.rule_id && m.role === a.role)).map((a) => ({ control_id: c.control_id, title: c.title, rule_id: a.rule_id, role: a.role }))),
      since: u.halt?.at ?? now().toISOString(),
      only_sign_offs: only,
    });
  }
  return waiting;
}

/**
 * The units `whoId` signed a control on: those with their
 * sign_control action on record and an intact attestation by them bound to
 * a revision the unit was checked on. An attestation edited afterwards no
 * longer reads as one, so it grants nothing.
 */
export function signedBy(consumerRoot: string, whoId: string): ReadonlySet<string> {
  const claimed = new Set(loadFactoryEvents(consumerRoot)
    .filter((e) => e.type === "operator_action" && e.actor?.id === whoId && (e.payload as { action?: string }).action === "sign_control" && e.unit_id)
    .map((e) => e.unit_id!));
  const store = new EvidenceStore({ repoRoot: consumerRoot });
  return new Set([...claimed].filter((unitId) => {
    const subjects = new Map(store.listForUnit(unitId).map((r) => [r.subject.commit, { commit: r.subject.commit, tree: r.subject.tree }]));
    return [...subjects.values()].some((subject) => attestationsFor(consumerRoot, subject).some((a) => a.by === whoId));
  }));
}

/**
 * Records `who`'s attestation of `ruleId` for `unitId`'s certified revision.
 * Throws ControlError when the unit has no certified revision or its branch
 * moved since, and AttestationError when no control names the rule or `who`
 * does not hold its role.
 */
export function signControlNow(consumerRoot: string, who: Identity, unitId: string, ruleId: string, packs: readonly LoadedPack[], note?: string, now: () => Date = () => new Date()): Signed {
  const events = loadFactoryEvents(consumerRoot);
  const unit = projectFactoryState(events, { now: now() }).units[unitId];
  if (!unit) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  const subject = lastChecked(consumerRoot, unitId);
  if (!subject) throw new ControlError(`${unitId} has no checked revision to sign yet`, "control.not_signable");
  const head = unitHead(consumerRoot, unitId);
  if (head !== null && head !== subject.commit) throw new ControlError(`${unitId}'s branch moved since it was last checked; it must be checked again before it is signed`, "control.not_signable");
  // Signed already, for this revision, by this person: the second click of a page that had not caught up. Nothing is recorded again.
  const already = attestationsFor(consumerRoot, subject).find((a) => a.rule_id === ruleId && a.by === who.id);
  if (already) {
    const left = stillNeeded(packs, notProvenOf(events, unitId), attestationsFor(consumerRoot, subject)).map((r) => r.rule_id);
    return { attestation: already, outcome: left.length > 0 ? `already signed; still waits for ${[...new Set(left)].join(", ")}` : `already signed; ${unit.state === "halted" ? "held for another reason" : `the unit is ${unit.state}`}` };
  }
  const attestation = recordAttestation(consumerRoot, packs, { ruleId, by: who.id, roles: who.signs_for ?? [], subject, ...(note ? { note } : {}), at: now() });
  // The risk owner's sign-off of a revision is their confirmation of the documents drafted for it (ADR-099 D5).
  const confirmed = packs.filter((p) => p.manifest.documents_confirmed_by === ruleId).flatMap((p) => confirmDraftsFor(p, subject.commit, who.id, process.env, now));
  const notProven = notProvenOf(events, unitId);
  const missing = stillNeeded(packs, notProven, attestationsFor(consumerRoot, subject)).map((r) => r.rule_id).filter((r, i, all) => all.indexOf(r) === i);
  let outcome = missing.length > 0 ? `still waits for ${missing.join(", ")}` : "signed";
  if (missing.length === 0 && unit.state === "halted" && unit.halt?.halt_code === "not_certified" && notProven.length > 0) {
    const registry = RunRegistry.resume(join(runtimeDir(consumerRoot), "runs", unit.run_id));
    outcome = recoverUnit(registry, unitId, "resume", { haltCode: "not_certified", attestationRecorded: true }).effect;
  }
  const documents = confirmed.length > 0 ? `; confirmed ${confirmed.map((d) => `${d.document} v${d.version}`).join(", ")}` : "";
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: "sign_control", target: `${unitId}:${ruleId}`, outcome: `${ruleId} signed as ${attestation.role} for ${subject.commit.slice(0, 12)}${documents}; ${outcome}` });
  return { attestation, outcome };
}

export { AttestationError };
