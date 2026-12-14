// Discarding a product plan before it is approved (ADR-109): every
// story it raised leaves the backlog, removed from the built-in kanban or
// closed in the project's tracker with a comment saying why, and the
// planning unit is recorded as discarded, so its words can be planned again
// as a unit of their own.

import { join } from "node:path";

import { AdapterError, callAdapter } from "../adapters/loader.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { redactText } from "../harness/redaction.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import type { PayloadUnitDecomposed } from "../types/generated/events/unit-decomposed.ts";
import { removeKanbanCards, type BacklogTracker } from "./backlog.ts";
import { productPlanStatus } from "./product-plan.ts";

// One tracker call per story, as the backlog's own calls are budgeted.
const TRACKER_TIMEOUT_MS = 20_000;
// Where a discarded story goes in a tracker whose workflow names no terminal state.
const DEFAULT_TERMINAL_STATE = "Done";

/** Why a plan was not discarded; nothing was recorded. */
export class PlanDiscardError extends Error {
  constructor(message: string, readonly failure_mode: "control.no_plan" | "control.intake_failed") {
    super(message);
    this.name = "PlanDiscardError";
  }
}

/**
 * Discards the plan waiting for review: its stories leave `tracker`'s
 * backlog and operator_action discard_plan is recorded on the planning unit.
 * `taken` says whether a key is on the line. Throws PlanDiscardError when no
 * plan waits for review (none, approved or discarded already), or when the
 * tracker refuses a story; then nothing is recorded. Returns the planning
 * unit and how many stories left.
 */
export async function discardPlan(consumerRoot: string, who: Identity, tracker: BacklogTracker, taken: (key: string) => boolean): Promise<{ readonly unit: string; readonly stories: number }> {
  const events = loadFactoryEvents(consumerRoot);
  const status = productPlanStatus(events, taken);
  if (status.kind !== "proposed") throw new PlanDiscardError(status.kind === "approved" ? `the plan was approved: ${status.skeleton} is on the line, so its stories are the team's work now` : "no plan is waiting for review", "control.no_plan");
  const planned = [...events].reverse().find((e) => e.type === "unit.decomposed" && e.unit_id === status.unit)!;
  const keys = (planned.payload as unknown as PayloadUnitDecomposed).children.map((c) => c.key);
  const left = tracker.kind === "kanban"
    ? `${removeKanbanCards(join(consumerRoot, tracker.kanbanPath), keys).length} removed from ${tracker.kanbanPath}`
    : await closeInTracker(consumerRoot, who, tracker, status.unit, keys);
  recordOperatorAction(consumerRoot, who, { runId: planned.run_id, unitId: status.unit, action: "discard_plan", target: status.unit, outcome: `plan discarded before approval; its ${keys.length} stories (${keys.join(", ")}): ${left}` });
  return { unit: status.unit, stories: keys.length };
}

/** Moves each story to the tracker's first terminal state with a comment; refuses with the stories it could not close. */
async function closeInTracker(consumerRoot: string, who: Identity, tracker: BacklogTracker, unit: string, keys: readonly string[]): Promise<string> {
  const state = tracker.terminalStates?.[0] ?? DEFAULT_TERMINAL_STATE;
  const call = (fn: string, args: string[]) => callAdapter({
    category: "tracker", impl: tracker.kind, fn, args, repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
    ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
  });
  const failed: string[] = [];
  for (const key of keys) {
    try {
      const moved = await call("tera_tracker_transition", [key, state]);
      const body = moved.parsed as { ok?: boolean; reason?: string; detail?: string } | undefined;
      if (body?.ok !== true) {
        failed.push(`${key} (${redactText(body?.detail ?? body?.reason ?? "no response")})`);
        continue;
      }
      await call("tera_tracker_add_comment", [key, `Not built: ${who.id} discarded the plan ${unit} before approving it, so this story was closed.`]);
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      failed.push(`${key} (${redactText(err.message)})`);
    }
  }
  if (failed.length > 0) throw new PlanDiscardError(`${tracker.kind} did not close ${failed.join(", ")}; the plan is not discarded: try again once the tracker answers`, "control.intake_failed");
  return `moved to ${state} in ${tracker.kind}`;
}
