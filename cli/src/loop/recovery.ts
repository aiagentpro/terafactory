// Typed recovery actions (W3-CORE-007, FR-RUN-03). Design: docs/design.md
// §7.4 (ADR-042). Exactly the five typed actions, each precondition-gated;
// a recovery whose precondition isn't met is refused with
// `recovery_no_relevant_change` and never mutates unit state — attempts
// and cost keep accumulating on the unit because nothing about it changed.
//
// Scope note: the actual signals a real precondition check needs
// (worktree diff hash, environment fingerprint, policy digest, plan
// digest) come from the worktree/harness/certify layers that don't exist
// yet. This module takes them as an explicit RecoveryContext input rather
// than computing them itself — the decision table is what's frozen here,
// not the data sources feeding it.

import type { RecoveryAction, UnitState } from "../types/generated/vocabulary.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";

export class RecoveryRefusedError extends Error {
  readonly code = "recovery_no_relevant_change";
  constructor(unitId: string, action: RecoveryAction) {
    super(`recovery "${action}" refused for ${unitId}: no relevant input changed since the HALT`);
    this.name = "RecoveryRefusedError";
  }
}

/**
 * HALTs whose cause is not in the unit's inputs: a person's stop, an
 * attempt that ran out of time, the agent's account refusing work
 * (the limit resets or someone signs in, outside the repository; ),
 * a pass that ended without finishing the unit, a person
 * closing its pull request, or the host holding its merge for a
 * review or branch rule given on the host (ADR-097).
 * factory/guardrails.md §3 names `resume` for each, so resuming needs no other change.
 */
export const RESUMABLE_AS_IS: ReadonlySet<string> = new Set(["operator_stop", "timeout", "agent_limit", "agent_signin", "stalled", "pr_closed", "merge_blocked"]);

/**
 * HALTs whose cause is on the git host (its checks unreadable or never started, its refusal of a push): the host's
 * account or service changes outside anything terafactory doctor can see, so Repair environment re-checks the unit's
 * committed work as it stands, with no agent, whenever a person asks (ADR-097).
 */
export const REPAIRABLE_AS_IS: ReadonlySet<string> = new Set(["checks_unavailable", "git_error"]);

export interface RecoveryContext {
  /** The halt code being recovered from (unit.halted), when recorded. */
  readonly haltCode?: string;
  readonly worktreeDiffChanged?: boolean;
  readonly environmentFingerprintChanged?: boolean;
  readonly policyDigestChanged?: boolean;
  readonly planDigestChanged?: boolean;
  /** baseline_failing: the default branch moved past the unit's base, and the failing check is not known to fail there. */
  readonly baseAdvanced?: boolean;
  /** baseline_failing: a baseline exception for the failing check just became effective (ADR-069). */
  readonly exceptionGranted?: boolean;
  /** not_certified: every sign-off its unproven controls need is now bound to its revision (ADR-040). */
  readonly attestationRecorded?: boolean;
  /** Present only for supersede_revision — the new revision's commit. */
  readonly newSubjectCommit?: string;
}

export type RecoveryEffect = "resumed" | "environment_repaired" | "replanned" | "policy_changed_reverified" | "superseded";

const RECOVERY = { kind: "system" as const, component: "recovery" };

function preconditionMet(action: RecoveryAction, ctx: RecoveryContext): boolean {
  switch (action) {
    case "resume":
      return RESUMABLE_AS_IS.has(ctx.haltCode ?? "") || Boolean(ctx.worktreeDiffChanged || ctx.environmentFingerprintChanged || ctx.policyDigestChanged || ctx.planDigestChanged || ctx.baseAdvanced || ctx.exceptionGranted || ctx.attestationRecorded);
    case "repair_environment":
      return REPAIRABLE_AS_IS.has(ctx.haltCode ?? "") || Boolean(ctx.environmentFingerprintChanged);
    case "correct_input":
      return Boolean(ctx.planDigestChanged);
    case "change_policy":
      return Boolean(ctx.policyDigestChanged);
    case "supersede_revision":
      return Boolean(ctx.newSubjectCommit);
  }
}

function effectFor(action: RecoveryAction): RecoveryEffect {
  switch (action) {
    case "resume": return "resumed";
    case "repair_environment": return "environment_repaired";
    case "correct_input": return "replanned";
    case "change_policy": return "policy_changed_reverified";
    case "supersede_revision": return "superseded";
  }
}

// Where the unit re-enters for each action once its precondition holds.
// resume/repair_environment go back to the station they halted from
// (§7.4); correct_input re-plans (back to `planned`); change_policy
// re-verifies. A unit stopped before planning re-plans; one halted past
// building re-verifies through `building`, the station the loop
// continues from, where its commit is checked before its agent is asked.
function resumeStation(haltedFrom: UnitState): UnitState {
  if (haltedFrom === "queued") return "planned";
  // The loop continues only planned and building units; one past building goes back to building and is re-checked as it stands before its agent is asked.
  if (haltedFrom === "verifying" || haltedFrom === "certified" || haltedFrom === "releasing") return "building";
  return haltedFrom;
}

function reentryStateFor(action: Exclude<RecoveryAction, "supersede_revision">, haltedFrom: UnitState): UnitState {
  switch (action) {
    case "resume":
    case "repair_environment":
      return resumeStation(haltedFrom);
    case "correct_input":
      return "planned";
    case "change_policy":
      // Re-verified by the loop: back to building, re-checked as it stands under the new policy first.
      return "building";
  }
}

export interface RecoveryResult {
  readonly effect: RecoveryEffect;
  readonly attemptNoBefore: number;
}

/**
 * Applies a recovery action to a halted unit. Throws RecoveryRefusedError
 * (never mutating anything) when the action's precondition isn't met.
 * For every other action, re-enters the unit at the appropriate station.
 * `supersede_revision` is different in kind: the *old* unit_id moves to
 * the terminal `superseded` state and a *new* unit_id (caller-supplied —
 * unit_id continuity across a superseded revision is a tracker/intake
 * policy decision, not this module's) is seeded directly at `verifying`
 * via the recovery-gated queued->verifying edge (state-machine.ts).
 */
export function recoverUnit(
  registry: RunRegistry,
  unitId: string,
  action: RecoveryAction,
  context: RecoveryContext,
  newUnitId?: string,
): RecoveryResult {
  const unit = registry.unit(unitId);
  if (!unit || unit.state !== "halted") {
    throw new Error(`recoverUnit: ${unitId} is not halted (state=${unit?.state ?? "unknown"})`);
  }
  const attemptNoBefore = unit.attempts_count;

  if (!preconditionMet(action, context)) {
    throw new RecoveryRefusedError(unitId, action);
  }

  if (action === "supersede_revision") {
    if (!newUnitId) throw new Error("recoverUnit: supersede_revision requires newUnitId");
    registry.transitionUnit(unitId, "superseded", RECOVERY);
    registry.transitionUnit(newUnitId, "verifying", RECOVERY);
    return { effect: "superseded", attemptNoBefore };
  }

  const haltedFrom = unit.halted_from ?? "queued";
  const reentryState = reentryStateFor(action, haltedFrom);
  registry.transitionUnit(unitId, reentryState, RECOVERY);
  return { effect: effectFor(action), attemptNoBefore };
}

/**
 * Gives a halted unit's ticket back: the unit ends superseded,
 * without being built, after `unit.given_back` records who and why. Only a
 * halted unit can be given back: one at work is stopped first. Leaving
 * `halted` is the recovery component's edge (state-machine.ts).
 */
/** A first change a person merged on the floor (ADR-110): recorded as theirs, never certified, and the unit ends superseded. */
export function mergeFirstChangeUnit(registry: RunRegistry, unitId: string, by: Writer, merged: { readonly commit: string; readonly verdict: string | null }): void {
  const unit = registry.unit(unitId);
  if (!unit || unit.state !== "halted") throw new Error(`mergeFirstChangeUnit: ${unitId} is not halted (state=${unit?.state ?? "unknown"})`);
  registry.recordUnitEvent(unitId, "unit.merged", { merged_by: by.component, merge_commit: merged.commit, certified: false, verdict: merged.verdict }, by);
  registry.transitionUnit(unitId, "superseded", RECOVERY);
}

export function giveBackUnit(registry: RunRegistry, unitId: string, by: Writer, reason: string): void {
  const unit = registry.unit(unitId);
  if (!unit || unit.state !== "halted") throw new Error(`giveBackUnit: ${unitId} is not halted (state=${unit?.state ?? "unknown"})`);
  registry.recordUnitEvent(unitId, "unit.given_back", { by: by.component, reason }, by);
  registry.transitionUnit(unitId, "superseded", RECOVERY);
}
