// The builder's questions on the ticket (ADR-093): when a unit stops
// for an answer, one comment goes on its ticket through the tracker adapter,
// its category's title first, then every question, what the agent looked at
// and the unit's floor page, redacted. Nothing waits on it: the unit is
// already in Needs a person and the line has gone on to other tickets. The
// comment's id, time and author are kept (intake.asked), so a reply after
// it is read as the answer (ticket-answers.ts).

import { AdapterError, callAdapter } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import { questionCategoryTitle } from "../loop/question-category.ts";
import type { PayloadIntakeAsked } from "../types/generated/events/intake-asked.ts";
import type { Question } from "../types/generated/events/unit-halted.ts";

// One tracker call; the write-back's bound.
const ADAPTER_TIMEOUT_MS = 20_000;

/** The comment's text: the title line, the questions numbered, what was looked at, and how to answer: a reply here, or the floor. */
export function questionComment(identifier: string, question: Question, floorUrl?: string): string {
  const lines = [
    `Needs an answer: ${questionCategoryTitle(question.category)}`,
    "",
    `terafactory stopped ${identifier} because the agent has no way to proceed without these answers; the line goes on with other tickets meanwhile.`,
    "",
    ...question.questions.map((q, i) => `${i + 1}. ${q}`),
    "",
    `The agent looked at: ${question.looked_at.join("; ")}`,
    "",
    // A reply after this comment is read as the answer, so replying here is the first way; the floor is the other.
    `Reply on this ticket to answer; the ticket restarts by itself. Or answer on the floor${floorUrl ? `: ${floorUrl}` : ", under Needs a person."}`,
  ];
  return redactText(lines.join("\n"));
}

export interface AskOptions {
  /** agentic.config.yaml `project.tracker`. */
  readonly trackerImpl: string;
  readonly issueKey: string;
  readonly question: Question;
  readonly floorUrl?: string;
  readonly repoRoot: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** The posted comment as the tracker answered it: what `intake.asked` records, so the reply after it can be found. */
export type Asked =
  | { readonly kind: "posted"; readonly comment: PayloadIntakeAsked }
  | { readonly kind: "not_posted"; readonly why: string };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/** Posts the one comment through `tera_tracker_add_comment`; never throws for the tracker's refusal: the stop stands either way. */
export async function askOnTicket(opts: AskOptions): Promise<Asked> {
  const notPosted = (why: string): Asked => ({ kind: "not_posted", why: `the questions were not posted on ${opts.issueKey}: ${redactText(why)}` });
  try {
    const result = await callAdapter({
      category: "tracker", impl: opts.trackerImpl, fn: "tera_tracker_add_comment",
      args: [opts.issueKey, questionComment(opts.issueKey, opts.question, opts.floorUrl)],
      repoRoot: opts.repoRoot, timeoutMs: ADAPTER_TIMEOUT_MS,
      ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
    });
    const body = result.parsed as { ok?: boolean; reason?: string; detail?: string; comment_id?: unknown; created_at?: unknown; author?: unknown } | undefined;
    if (body?.ok !== true) return notPosted(body?.detail ?? body?.reason ?? "no response");
    return {
      kind: "posted",
      comment: {
        ticket: opts.issueKey,
        ...(nonEmpty(body.comment_id) ? { comment_id: body.comment_id } : {}),
        ...(nonEmpty(body.created_at) ? { created_at: body.created_at } : {}),
        ...(nonEmpty(body.author) ? { author: body.author } : {}),
      },
    };
  } catch (err) {
    if (err instanceof AdapterError) return notPosted(err.message);
    throw err;
  }
}
