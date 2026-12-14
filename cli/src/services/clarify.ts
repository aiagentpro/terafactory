// Clarify the ticket from the floor. A person adds what the agent
// needs to know, without leaving the floor and without rewriting the
// tracker's text: on kanban.md a line under the card; on a networked tracker
// a comment, and intake.clarified on the run, which the loop reads into the
// ticket's section of every later prompt (ticketAsPrompted). A tracker that
// refuses the comment leaves everything as it was. correct_input then sees
// the ticket changed and re-plans the unit. An answer to the builder's
// questions is added the same way and re-plans the unit itself;
// a reply on the tracker after the questions is applied by the same
// function when the loop polls (ticket-answers.ts).

import { join } from "node:path";

import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { redactText } from "../harness/redaction.ts";
import { RunRegistry } from "../loop/run-registry.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { appendToKanbanCard, BacklogError, type BacklogTracker } from "./backlog.ts";
import { ControlError } from "./control.ts";
import { namedRecovery } from "../loop/halt-codes.ts";
import { questionCategoryTitle } from "../loop/question-category.ts";
import { recoverUnit } from "../loop/recovery.ts";
import type { UnitSummary } from "../types/generated/factory-state.ts";

// One tracker call; the backlog's bound.
const ADAPTER_TIMEOUT_MS = 20_000;
// What a clarification may hold; the event's own limit.
const TEXT_MAX = 2000;
// Units whose ticket no longer matters to the loop.
const ENDED: ReadonlySet<string> = new Set(["released", "superseded"]);

/**
 * Adds `text` to `unitId`'s ticket. Throws ControlError for an empty text
 * or a unit that has ended, and BacklogError when the tracker refuses.
 */
export async function clarifyNow(consumerRoot: string, who: Identity, unitId: string, text: string, tracker: BacklogTracker): Promise<void> {
  const said = cleaned(text);
  if (said === "") throw new ControlError("Write what the ticket should say; the clarification goes on the ticket.", "control.reason_required");
  const unit = unitOf(consumerRoot, unitId);
  if (ENDED.has(unit.state)) throw new ControlError(`${unitId} has ended (${unit.state}); a clarification would change nothing`, "control.nothing_to_do");
  await addToTicket(consumerRoot, unitId, tracker, `Clarification by ${who.id} on the terafactory floor: ${said}`, "clarification");
  RunRegistry.resume(join(runtimeDir(consumerRoot), "runs", unit.run_id)).recordRunEvent("intake.clarified", { ticket: unitId, by: who.id, text: said }, { kind: "operator", component: who.id });
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: "clarify", target: unitId, outcome: tracker.kind === "kanban" ? `clarified under the card in ${tracker.kanbanPath}` : `clarified as a comment on the ${tracker.kind} ticket` });
}

/**
 * Answers on the floor the questions `unitId`'s builder stopped with (ADR-093):
 * the answer goes on the ticket as a clarification does, is recorded with the
 * questions it answers, and the stop's correct_input recovery is taken, so
 * the line plans the unit again with the answer in its prompt; attempts and
 * budget keep accumulating (ADR-042). Returns the recovery's effect. Throws
 * ControlError for an empty answer or a unit not waiting for one, and
 * BacklogError when the tracker refuses (then nothing changes).
 */
export async function answerNow(consumerRoot: string, who: Identity, unitId: string, text: string, tracker: BacklogTracker): Promise<string> {
  return applyAnswer(consumerRoot, { id: who.id, roles: who.roles, via: "floor" }, unitId, text, tracker);
}

/** Who answered, and where: a person signed in on the floor, or the author of a reply on the tracker. */
export interface Answerer {
  readonly id: string;
  /** The person's floor roles; none for a tracker author, whom the tracker's own permissions let comment. */
  readonly roles: Identity["roles"];
  readonly via: "floor" | "tracker";
  /** The tracker comment a reply was, so it is taken once. */
  readonly commentId?: string;
}

/**
 * The one way an answer restarts a unit, from the floor or from a reply on
 * the tracker: redacted, it goes on the ticket (a floor answer as a line
 * under the card or a comment; a tracker reply is on the ticket already, so
 * only kanban.md, which the prompt reads from the card, gets the line), is
 * recorded as intake.clarified with the questions it answers, and takes
 * the stop's correct_input. Returns the recovery's effect. Throws
 * ControlError for an empty answer or a unit not waiting for one, and
 * BacklogError when the tracker refuses (then nothing changes).
 */
export async function applyAnswer(consumerRoot: string, by: Answerer, unitId: string, text: string, tracker: BacklogTracker): Promise<string> {
  const said = cleaned(text);
  if (said === "") throw new ControlError("Write the answer; it goes on the ticket and to the agent.", "control.reason_required");
  const unit = unitOf(consumerRoot, unitId);
  const question = unit.state === "halted" ? unit.halt?.question : undefined;
  if (!question || !namedRecovery(unit.halt!.halt_code, unit.halt!.recovery_actions).includes("correct_input")) {
    throw new ControlError(`${unitId} is not waiting for an answer`, "control.nothing_to_do");
  }
  const asked = question.questions.join(" / ");
  if (by.via === "floor") await addToTicket(consumerRoot, unitId, tracker, `Answer by ${by.id} on the terafactory floor to "${asked}": ${said}`, "answer");
  else if (tracker.kind === "kanban") appendToKanbanCard(join(consumerRoot, tracker.kanbanPath), unitId, [`  Answer by ${by.id} on the ticket to "${asked}": ${said}`]);
  const registry = RunRegistry.resume(join(runtimeDir(consumerRoot), "runs", unit.run_id));
  registry.recordRunEvent("intake.clarified", { ticket: unitId, by: by.id, text: said, questions: question.questions, via: by.via, ...(by.commentId !== undefined ? { comment_id: by.commentId } : {}) }, { kind: "operator", component: by.id });
  // The answer is the change to the ticket correct_input needs: the person presses nothing else.
  const { effect } = recoverUnit(registry, unitId, "correct_input", { haltCode: unit.halt!.halt_code, planDigestChanged: true });
  const where = by.via === "floor" ? "" : ` in a reply on the ${tracker.kind} ticket`;
  recordOperatorAction(consumerRoot, by, { runId: unit.run_id, unitId, action: "answer", target: unitId, outcome: `answered ${questionCategoryTitle(question.category).toLowerCase()}${where}; ${effect}` });
  return effect;
}

/** What an answer or clarification may say: whitespace collapsed, redacted, at most the event's limit; "" for nothing. */
export const cleaned = (text: string): string => redactText(text.replace(/\s+/g, " ").trim()).slice(0, TEXT_MAX);

function unitOf(consumerRoot: string, unitId: string): UnitSummary {
  const unit = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units[unitId];
  if (!unit) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  return unit;
}

/** `words` on the ticket: a line under the card on kanban.md, a comment on a networked tracker; a refusal adds nothing. */
async function addToTicket(consumerRoot: string, unitId: string, tracker: BacklogTracker, words: string, what: "clarification" | "answer"): Promise<void> {
  if (tracker.kind === "kanban") {
    appendToKanbanCard(join(consumerRoot, tracker.kanbanPath), unitId, [`  ${words}`]);
    return;
  }
  let body: { ok?: boolean; reason?: string; detail?: string } | undefined;
  try {
    body = (await callAdapter({ category: "tracker", impl: tracker.kind, fn: "tera_tracker_add_comment", args: [unitId, words], repoRoot: consumerRoot, timeoutMs: ADAPTER_TIMEOUT_MS, ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}) })).parsed as typeof body;
  } catch (err) {
    if (err instanceof AdapterError) throw new BacklogError(`${tracker.kind} is unavailable: ${redactText(err.message)}`, "control.intake_failed");
    throw err;
  }
  if (body?.ok !== true) throw new BacklogError(`${tracker.kind} refused the ${what} on ${unitId}: ${redactText(body?.detail ?? body?.reason ?? "no response")}; nothing was added`, "control.intake_failed");
}
