// A reply on the tracker read as the answer (ADR-093). When the
// loop polls, each unit halted with the builder's questions has its
// ticket's comments listed through `tera_tracker_list_comments`; the first
// comment after the question comment (intake.asked) that the factory's own
// account did not write is the answer, applied exactly as the floor's
// answer is (applyAnswer), so the unit restarts within the poll. Comments
// before the question, the factory's own, and a reply already taken are
// never read as an answer; once answered, the unit is no longer halted, so
// a second reply changes nothing.

import { join } from "node:path";
import { existsSync } from "node:fs";

import { redactText } from "../harness/redaction.ts";
import { readEventLog } from "../loop/event-log.ts";
import { namedRecovery } from "../loop/halt-codes.ts";
import { eventsPath } from "../loop/run-registry.ts";
import { listComments, TrackerReadError } from "../loop/shell-tracker.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { PayloadIntakeAsked } from "../types/generated/events/intake-asked.ts";
import type { PayloadIntakeClarified } from "../types/generated/events/intake-clarified.ts";
import type { Comment } from "../types/generated/tracker-comments.ts";
import { BacklogError, type BacklogTracker } from "./backlog.ts";
import { applyAnswer, cleaned } from "./clarify.ts";
import { ControlError } from "./control.ts";

/** Where a reply must come after: the question comment as posted, else the halt itself. */
export interface QuestionAnchor {
  readonly asked?: PayloadIntakeAsked;
  /** The unit.halted time: the line when the question comment's own id and time are not known. */
  readonly haltedAt: string;
}

/**
 * The reply that answers the question: the first comment after the question
 * comment (by position when its id is listed, else by time) whose author is
 * known, is not one of `own` and was not taken before, and that says
 * something. Undefined when there is none yet.
 */
export function replyAfterQuestion(comments: readonly Comment[], anchor: QuestionAnchor, own: ReadonlySet<string>, taken: ReadonlySet<string>): Comment | undefined {
  const at = anchor.asked?.comment_id !== undefined ? comments.findIndex((c) => c.id === anchor.asked!.comment_id) : -1;
  const since = Date.parse(anchor.asked?.created_at ?? anchor.haltedAt);
  const after = at >= 0 ? comments.slice(at + 1) : comments.filter((c) => Date.parse(c.created_at) > since);
  return after.find((c) => c.author !== null && !own.has(c.author) && !taken.has(c.id) && cleaned(c.body) !== "");
}

export interface TicketAnswersOptions {
  readonly consumerRoot: string;
  /** agentic.config.yaml `project.tracker`: the adapter whose comments are read. */
  readonly trackerImpl: string;
  /** Where an answer is put for the prompt: kanban.md takes a line under the card. */
  readonly tracker: BacklogTracker;
  /** agentic.config.yaml `factory.assignee`: the factory's own account, whose comments are never an answer. */
  readonly factoryAccount?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly terafactoryRoot?: string;
}

export interface TicketAnswers {
  /** The units a reply restarted, each with the recovery's effect. */
  readonly answered: readonly { readonly unitId: string; readonly by: string; readonly effect: string }[];
  /** Tickets whose comments could not be read or whose reply could not be applied; the unit stays where it was. */
  readonly errors: readonly { readonly identifier: string; readonly message: string }[];
}

/** Reads each waiting unit's ticket for a reply and applies the one it finds. Never throws for one ticket's trouble. */
export async function takeTicketAnswers(opts: TicketAnswersOptions): Promise<TicketAnswers> {
  const answered: { unitId: string; by: string; effect: string }[] = [];
  const errors: { identifier: string; message: string }[] = [];
  const units = projectFactoryState(loadFactoryEvents(opts.consumerRoot), { now: new Date() }).units;
  for (const [unitId, unit] of Object.entries(units)) {
    const halt = unit.state === "halted" ? unit.halt : undefined;
    if (!halt?.question || halt.at === undefined || !namedRecovery(halt.halt_code, halt.recovery_actions).includes("correct_input")) continue;
    const runEvents = runEventsOf(opts.consumerRoot, unit.run_id);
    // The question comment of this halt: one posted at or after it, the latest.
    const asked = runEvents.filter((e) => e.type === "intake.asked" && e.ts >= halt.at! && (e.payload as unknown as PayloadIntakeAsked).ticket === unitId).at(-1)?.payload as PayloadIntakeAsked | undefined;
    const taken = new Set(runEvents.filter((e) => e.type === "intake.clarified").map((e) => e.payload as unknown as PayloadIntakeClarified).filter((c) => c.ticket === unitId && c.comment_id !== undefined).map((c) => c.comment_id!));
    const own = new Set([asked?.author, opts.factoryAccount].filter((a): a is string => a !== undefined && a !== ""));
    let reply: Comment | undefined;
    try {
      const { comments } = await listComments({
        impl: opts.trackerImpl, issueKey: unitId, repoRoot: opts.consumerRoot,
        ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
      });
      reply = replyAfterQuestion(comments, { ...(asked ? { asked } : {}), haltedAt: halt.at }, own, taken);
    } catch (err) {
      if (!(err instanceof TrackerReadError)) throw err;
      errors.push({ identifier: unitId, message: `the replies on ${unitId} were not read: ${redactText(err.message)}` });
      continue;
    }
    if (!reply) continue;
    const by = (reply.author_name ?? reply.author!).replace(/\s+/g, " ").trim() || reply.author!;
    try {
      const effect = await applyAnswer(opts.consumerRoot, { id: by, roles: [], via: "tracker", commentId: reply.id }, unitId, reply.body, opts.tracker);
      answered.push({ unitId, by, effect });
    } catch (err) {
      // Answered on the floor meanwhile, or a refusal: the reply is left for a person, the unit as it is.
      if (!(err instanceof ControlError) && !(err instanceof BacklogError)) throw err;
      errors.push({ identifier: unitId, message: `the reply on ${unitId} was not taken as the answer: ${redactText(err.message)}` });
    }
  }
  return { answered, errors };
}

function runEventsOf(consumerRoot: string, runId: string): ReturnType<typeof readEventLog> {
  const path = eventsPath(join(runtimeDir(consumerRoot), "runs", runId));
  return existsSync(path) ? readEventLog(path) : [];
}
