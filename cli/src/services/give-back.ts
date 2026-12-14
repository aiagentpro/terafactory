// Give back: a person ends a unit that should not be built, and its
// ticket goes back where work waits. The tracker moves first: the ticket is
// unassigned from the factory and returned to the first backlog state (on
// kanban.md, the card moves back), with the reason as a comment. If the
// tracker refuses, nothing changes: a ticket still active would only be
// taken in again. Then the pull request is closed with the reason (the
// branch is kept), the unit ends superseded after unit.given_back, and the
// learn step records the outcome. Sending the ticket again starts a new run.

import { join } from "node:path";

import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { redactText } from "../harness/redaction.ts";
import { giveBackUnit } from "../loop/recovery.ts";
import { eventsPath, RunRegistry } from "../loop/run-registry.ts";
import { readEventLog } from "../loop/event-log.ts";
import { recordLearning } from "../memory/record-learning.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import { appendToKanbanCard, BacklogError, moveKanbanCard, type BacklogTracker } from "./backlog.ts";
import { ControlError } from "./control.ts";

// One tracker or git host call; the backlog's bound.
const ADAPTER_TIMEOUT_MS = 20_000;
// What a reason may hold; the event's own limit.
const REASON_MAX = 2000;
// Where a kanban.md card goes back to when WORKFLOW.md names no backlog state.
const DEFAULT_BACKLOG_STATE = "Backlog";
// The one state a GitHub issue waits in; its tracker has no other.
const GITHUB_WAITING = "open";
const LEARN_WRITER = { kind: "system" as const, component: "learn" };

export interface GiveBackContext {
  readonly tracker: BacklogTracker;
  readonly gitHost: string;
}

export interface GivenBack {
  readonly unit: string;
  readonly outcome: string;
}

/**
 * Gives `unitId`'s ticket back for `reason`. Throws ControlError when the
 * unit is not halted (stop it first) or no reason is given, and
 * BacklogError when the tracker refuses to take the ticket back.
 */
export async function giveBackNow(consumerRoot: string, who: Identity, unitId: string, reason: string, ctx: GiveBackContext): Promise<GivenBack> {
  const why = redactText(reason.replace(/\s+/g, " ").trim()).slice(0, REASON_MAX);
  if (why === "") throw new ControlError("Say why the ticket is given back; the reason goes on the ticket.", "control.reason_required");
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const unit = state.units[unitId];
  if (!unit) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  if (unit.state !== "halted") throw new ControlError(`${unitId} is ${unit.state}: stop it first, then give it back`, "control.not_halted");
  const runDir = join(runtimeDir(consumerRoot), "runs", unit.run_id);
  const pr = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId && e.type === "unit.pr_opened").at(-1)?.payload as { pr_number?: number; pr_url?: string } | undefined;
  const words = `Given back by ${who.id} on the terafactory floor: ${why}${pr?.pr_url ? ` (pull request ${pr.pr_url}, branch kept)` : ""}`;

  // The tracker first: while the ticket is still active the loop would only take it in again.
  // GitHub issues have no workflow states: a ticket waits while it is open (ADR-097).
  const backlogState = ctx.tracker.backlogStates[0] ?? (ctx.tracker.kind === "kanban" ? DEFAULT_BACKLOG_STATE : ctx.tracker.kind === "github" ? GITHUB_WAITING : undefined);
  if (!backlogState) throw new BacklogError(`WORKFLOW.md names no backlog state to return ${unitId} to (tracker.backlog_states)`, "control.not_set_up");
  const notes: string[] = [];
  if (ctx.tracker.kind === "kanban") {
    const path = join(consumerRoot, ctx.tracker.kanbanPath);
    moveKanbanCard(path, unitId, backlogState);
    appendToKanbanCard(path, unitId, [`  ${words}`]);
  } else {
    await must(consumerRoot, ctx.tracker, "tera_tracker_unassign", [unitId, ctx.tracker.assignee ?? ""], `unassign ${unitId}`);
    await must(consumerRoot, ctx.tracker, "tera_tracker_transition", [unitId, backlogState], `move ${unitId} to ${backlogState}`);
    notes.push(await attempt(consumerRoot, { category: "tracker", impl: ctx.tracker.kind }, ctx.tracker, "tera_tracker_add_comment", [unitId, words], "the reason on the ticket"));
  }
  if (pr?.pr_number !== undefined && ctx.gitHost !== "none") {
    notes.push(await attempt(consumerRoot, { category: "git", impl: ctx.gitHost }, ctx.tracker, "tera_git_pr_close", [String(pr.pr_number), words], `pull request #${pr.pr_number} closed`));
  }

  const registry = RunRegistry.resume(runDir);
  giveBackUnit(registry, unitId, { kind: "operator", component: who.id }, why);
  // The run ends with its only unit; a run with others still open stays open.
  const open = Object.entries(projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units).filter(([, u]) => u.run_id === unit.run_id && u.state !== "superseded" && u.state !== "released");
  if (open.length === 0) registry.endRun("superseded", { kind: "operator", component: who.id });
  learnGivenBack(consumerRoot, registry, unitId, who, why);
  const outcome = [`given back to ${backlogState}`, ...notes.filter(Boolean)].join("; ");
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: "give_back", target: unitId, outcome });
  return { unit: unitId, outcome };
}

/** A tracker call the give-back cannot go on without: a refusal leaves everything as it was. */
async function must(consumerRoot: string, tracker: BacklogTracker, fn: string, args: readonly string[], what: string): Promise<void> {
  let parsed: { ok?: boolean; reason?: string; detail?: string } | undefined;
  try {
    parsed = (await callAdapter({ category: "tracker", impl: tracker.kind, fn, args: [...args], repoRoot: consumerRoot, timeoutMs: ADAPTER_TIMEOUT_MS, ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}) })).parsed as typeof parsed;
  } catch (err) {
    if (err instanceof AdapterError) throw new BacklogError(`${tracker.kind} is unavailable: ${redactText(err.message)}`, "control.intake_failed");
    throw err;
  }
  if (parsed?.ok !== true) throw new BacklogError(`${tracker.kind} refused to ${what}: ${redactText(parsed?.detail ?? parsed?.reason ?? "no response")}; nothing was given back`, "control.intake_failed");
}

/** A call the give-back reports on but does not depend on; answers what happened, in words. */
async function attempt(consumerRoot: string, adapter: { readonly category: "tracker" | "git"; readonly impl: string }, tracker: BacklogTracker, fn: string, args: readonly string[], done: string): Promise<string> {
  try {
    const r = await callAdapter({ category: adapter.category, impl: adapter.impl, fn, args: [...args], repoRoot: consumerRoot, timeoutMs: ADAPTER_TIMEOUT_MS, ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}) });
    const body = r.parsed as { ok?: boolean; reason?: string } | undefined;
    return body?.ok === true ? done : `not done (${done}): ${redactText(body?.reason ?? "no answer")}`;
  } catch (err) {
    if (err instanceof AdapterError) return `not done (${done}): ${redactText(err.message)}`;
    throw err;
  }
}

/** The learn step on this terminal outcome (FR-LEARN-01): HALT(given_back) with the reason. */
function learnGivenBack(consumerRoot: string, registry: RunRegistry, unitId: string, who: Identity, why: string): void {
  const delta = { workflow: "unit", traceId: newTraceId(), date: new Date().toISOString().slice(0, 10), station: "builder", outcome: "HALT" as const, failureMode: "given_back", notes: `${unitId}: given back by ${who.id} — ${why}` };
  const result = recordLearning({ consumerRoot, delta });
  const base = { workflow: delta.workflow, terminal_outcome: delta.outcome };
  if (result.kind === "recorded") registry.recordUnitEvent(unitId, "learn.delta_written", { ...base, entry_heading: result.entryHeading }, LEARN_WRITER);
  else registry.recordUnitEvent(unitId, "learn.failed", { ...base, failure_mode: result.failure_mode, detail: result.detail }, LEARN_WRITER);
}
