// Approving the criteria an inspector drafted (FR-PLAN-02): a
// ticket that stated no acceptance criteria had them drafted by the
// inspector in the loop. They are evidence until a Product Owner or an
// Engineering Lead (approve_criteria) approves them here; from then they
// decide the change like the ticket's own, and a unit held for them is
// checked again against them.

import { join } from "node:path";

import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { draftedCriteriaDigest, keptInspection } from "../loop/inspection.ts";
import { namedRecovery } from "../loop/halt-codes.ts";
import { recoverUnit } from "../loop/recovery.ts";
import { RunRegistry } from "../loop/run-registry.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { RecoveryAction } from "../types/generated/vocabulary.ts";
import { ControlError } from "./control.ts";

/** The criteria the inspector drafted for `unitId`, and whether a person approved them as they stand; null when none were drafted. */
export function draftedCriteria(consumerRoot: string, runId: string, unitId: string): { readonly digest: string; readonly approved_by: string | null } | null {
  const inspection = keptInspection(join(runtimeDir(consumerRoot), "runs", runId), unitId);
  if (!inspection || inspection.kind !== "written" || !inspection.drafted) return null;
  const digest = draftedCriteriaDigest(inspection);
  const approval = loadFactoryEvents(consumerRoot).filter((e) => e.unit_id === unitId && e.type === "operator_action" && (e.payload as { action?: string; target?: string }).action === "approve_criteria" && (e.payload as { target?: string }).target === `${unitId}:${digest}`).at(-1);
  return { digest, approved_by: approval ? approval.actor.id : null };
}

/**
 * Records `who`'s approval of the criteria the inspector drafted for
 * `unitId` as they stand. A unit halted with them unproven is sent back
 * to be checked against them (correct_input: its criteria changed).
 * Throws ControlError when the unit is unknown or has no drafted criteria.
 */
export function approveDraftedCriteria(consumerRoot: string, who: Identity, unitId: string, now: () => Date = () => new Date()): { readonly outcome: string } {
  const unit = projectFactoryState(loadFactoryEvents(consumerRoot), { now: now() }).units[unitId];
  if (!unit) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  const drafted = draftedCriteria(consumerRoot, unit.run_id, unitId);
  if (!drafted) throw new ControlError(`${unitId}'s criteria were not drafted by the inspector: there is nothing to approve here`, "control.nothing_to_do");
  if (drafted.approved_by) return { outcome: `already approved by ${drafted.approved_by}` };
  let outcome = "approved; they decide the next check of the change";
  const recoveries = unit.state === "halted" && unit.halt ? namedRecovery(unit.halt.halt_code, unit.halt.recovery_actions as RecoveryAction[]) : [];
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: "approve_criteria", target: `${unitId}:${drafted.digest}`, outcome });
  if (recoveries.includes("correct_input")) {
    const registry = RunRegistry.resume(join(runtimeDir(consumerRoot), "runs", unit.run_id));
    outcome = `approved; ${recoverUnit(registry, unitId, "correct_input", { haltCode: unit.halt!.halt_code, planDigestChanged: true }).effect}`;
  }
  return { outcome };
}
