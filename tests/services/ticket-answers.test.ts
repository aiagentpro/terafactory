// (ADR-093): which comment on the ticket is the answer to the
// builder's questions. The first one after the question comment, by
// position when its id is listed, else by time, that a person other than
// the factory wrote, that was not taken before and that says something.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { replyAfterQuestion } from "../../cli/src/services/ticket-answers.ts";
import type { Comment } from "../../cli/src/types/generated/tracker-comments.ts";

const c = (id: string, author: string | null, created_at: string, body = `comment ${id}`): Comment => ({ id, author, created_at, body });
const OWN = new Set(["tera-bot"]);
const NONE = new Set<string>();
const THREAD = [
  c("1", "sam", "2026-10-12T09:00:00Z", "an earlier comment"),
  c("2", "tera-bot", "2026-10-12T10:00:00Z", "Needs an answer: x"),
  c("3", "tera-bot", "2026-10-12T10:01:00Z", "the factory's own"),
  c("4", null, "2026-10-12T10:02:00Z", "from an app"),
  c("5", "sam", "2026-10-12T10:03:00Z", "   \n "),
  c("6", "priya", "2026-10-12T10:04:00Z", "A CSV download."),
  c("7", "sam", "2026-10-12T10:05:00Z", "and totals"),
];
const ASKED = { ticket: "KT-1", comment_id: "2", created_at: "2026-10-12T10:00:00Z", author: "tera-bot" };

describe("replyAfterQuestion (KT-482)", () => {
  it("takes the first person's reply after the question, past the factory's own, an app's and an empty one", () => {
    assert.equal(replyAfterQuestion(THREAD, { asked: ASKED, haltedAt: "2026-10-12T09:59:00Z" }, OWN, NONE)?.id, "6");
  });

  it("never takes a comment from before the question, or a reply already taken", () => {
    assert.equal(replyAfterQuestion(THREAD.slice(0, 5), { asked: ASKED, haltedAt: "2026-10-12T09:59:00Z" }, OWN, NONE), undefined, "nothing after the question yet");
    assert.equal(replyAfterQuestion(THREAD, { asked: ASKED, haltedAt: "2026-10-12T09:59:00Z" }, OWN, new Set(["6"]))?.id, "7");
  });

  it("orders by position when the question comment is listed, so a reply in the same second still counts", () => {
    const sameSecond = [c("2", "tera-bot", "2026-10-12T10:00:00Z"), c("3", "sam", "2026-10-12T10:00:00Z", "yes")];
    assert.equal(replyAfterQuestion(sameSecond, { asked: ASKED, haltedAt: "2026-10-12T09:59:00Z" }, OWN, NONE)?.id, "3");
  });

  it("falls back to the question's time, then the halt's, when its comment is not listed or was not posted", () => {
    assert.equal(replyAfterQuestion(THREAD.filter((x) => x.id !== "2"), { asked: ASKED, haltedAt: "2026-10-12T09:59:00Z" }, OWN, NONE)?.id, "6");
    assert.equal(replyAfterQuestion(THREAD, { haltedAt: "2026-10-12T10:03:30Z" }, OWN, NONE)?.id, "6");
    assert.equal(replyAfterQuestion(THREAD, { haltedAt: "2026-10-12T08:00:00Z" }, OWN, NONE)?.id, "1", "with nothing posted, anything a person wrote after the halt");
  });

  it("compares the tracker's own time formats as times", () => {
    const jira = [c("10", "acc-sam", "2026-10-12T11:30:00.000+0100", "before"), c("11", "acc-sam", "2026-10-12T11:30:00.000+0000", "after")];
    assert.equal(replyAfterQuestion(jira, { haltedAt: "2026-10-12T10:45:00.000Z" }, OWN, NONE)?.id, "11");
  });
});
