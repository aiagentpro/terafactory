// a plan's story read for review from its own ticket text,
// as a product plan writes it on kanban.md: paragraphs wrapped by the agent,
// assumptions among them, criteria, and the card's bookkeeping lines.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { storyDetail } from "../../cli/src/services/plan-review.ts";
import { planInReview, planningProgress, withStories, type ProductPlanStatus } from "../../cli/src/services/product-plan.ts";

const CARD = [
  "Parent: PLAN-AB12CD34EF",
  "Epic: Foundation",
  "A prospective customer opens the site, fills in the",
  "application form and is shown a reference number.",
  "Why it matters: it proves the whole path before the",
  "other stories are added.",
  "Assumed: the stack, because the description names none. A small Python web",
  "application with SQLite for storage. The team can change it before",
  "approving.",
  "Assumed: contact details mean an email address and a phone number.",
  "This story accepts a complete, valid form. Refusing invalid entries",
  "is the next story.",
  "Assumed rules (the bank can change them): income is a whole number of dollars.",
  "PLAN-AB12CD34EF-AC1: given a fresh install, when the home page is opened, then the application form is shown (check: holdout.acceptance).",
  "PLAN-AB12CD34EF-AC2: when the form is sent, then a reference number shows (check: holdout.acceptance).",
  "Files: app/main.py, tests/test_apply.py",
  "Blocked by: WEB-1, WEB-2",
].join("\n");

describe("a plan's story as the review reads it (KT-737, KT-738)", () => {
  it("parts what it does from its assumptions, criteria and the stories it waits for, keeping wrapped paragraphs whole", () => {
    const d = storyDetail(CARD);
    assert.deepEqual(d.assumptions, [
      "the stack, because the description names none. A small Python web application with SQLite for storage. The team can change it before approving.",
      "contact details mean an email address and a phone number.",
      "Assumed rules (the bank can change them): income is a whole number of dollars.",
    ]);
    assert.equal(d.about, "A prospective customer opens the site, fills in the application form and is shown a reference number.\n\nWhy it matters: it proves the whole path before the other stories are added.\n\nThis story accepts a complete, valid form. Refusing invalid entries is the next story.");
    assert.deepEqual(d.criteria.map((c) => [c.ac_id, c.given, c.when, c.check]), [["PLAN-AB12CD34EF-AC1", "a fresh install", "the home page is opened", "holdout.acceptance"], ["PLAN-AB12CD34EF-AC2", "the current system", "the form is sent", "holdout.acceptance"]]);
    assert.deepEqual(d.after, ["WEB-1", "WEB-2"]);
    assert.deepEqual(storyDetail(null), { about: "", criteria: [], assumptions: [], after: [] });
  });

  it("gives review the detail and an approved plan whether each story was sent, in the plan's order", () => {
    const events = [{ type: "unit.decomposed", unit_id: "PLAN-1", payload: { children: [{ ref: "a", key: "WEB-1" }, { ref: "b", key: "WEB-2" }], plan_digest: `sha256:${"0".repeat(64)}`, epics: [{ title: "Foundation", keys: ["WEB-1"] }] } }];
    const tickets: Record<string, { title: string; description?: string; sent?: boolean }> = { "WEB-1": { title: "Apply", description: CARD, sent: true }, "WEB-2": { title: "Review" } };
    const proposed = withStories({ kind: "proposed", unit: "PLAN-1", skeleton: "WEB-1", stories: 2, epics: [] }, events, (k) => tickets[k]) as Extract<ProductPlanStatus, { kind: "proposed" }>;
    assert.equal(proposed.items![0]!.assumptions!.length, 3);
    assert.deepEqual(proposed.items![1], { key: "WEB-2", title: "Review", epic: null }, "a ticket with no text keeps its title alone");
    const approved = withStories({ kind: "approved", unit: "PLAN-1", skeleton: "WEB-1" }, events, (k) => tickets[k]) as Extract<ProductPlanStatus, { kind: "approved" }>;
    assert.deepEqual(approved.items, [{ key: "WEB-1", title: "Apply", epic: "Foundation", after: ["WEB-1", "WEB-2"], sent: true }, { key: "WEB-2", title: "Review", epic: null }], "an approved plan carries no review detail");
  });

  it("says where a plan being written stands, from its own events, and how long this project's plans took (KT-743)", () => {
    const ev = (type: string, unit_id: string, ts: string, payload: unknown = {}) => ({ type, unit_id, ts, payload });
    const earlier = [ev("attempt.started", "PLAN-OLD1", "2026-11-02T10:00:00Z"), ev("plan.triaged", "PLAN-OLD1", "2026-11-02T10:02:00Z"), ev("attempt.started", "PLAN-OLD2", "2026-11-02T11:00:00Z"), ev("unit.decomposed", "PLAN-OLD2", "2026-11-02T11:04:00Z")];
    assert.deepEqual(planningProgress(earlier, "PLAN-NEW"), { step: "waiting", corrections: 0, usual_ms: 240_000 }, "the median of the earlier plans, the longer of two");
    const now = [...earlier, ev("attempt.started", "PLAN-NEW", "2026-11-02T12:00:00Z"), ev("harness.activity", "PLAN-NEW", "2026-11-02T12:00:10Z", { kind: "command", text: "rg --files" })];
    assert.deepEqual(planningProgress(now, "PLAN-NEW"), { step: "reading", corrections: 0, doing: "looking through the project", usual_ms: 240_000 });
    const writing = [...now, ev("harness.activity", "PLAN-NEW", "2026-11-02T12:01:00Z", { kind: "file_change", text: "wrote unit-plan.yaml with a secret-looking line" })];
    assert.equal(planningProgress(writing, "PLAN-NEW").step, "writing");
    assert.equal(planningProgress(writing, "PLAN-NEW").doing, "writing the stories and their acceptance criteria", "fixed words, never the activity's own text");
    const sentBack = [...writing, ev("attempt.finished", "PLAN-NEW", "2026-11-02T12:02:00Z"), ev("attempt.feedback", "PLAN-NEW", "2026-11-02T12:02:01Z"), ev("attempt.started", "PLAN-NEW", "2026-11-02T12:02:02Z")];
    assert.deepEqual([planningProgress(sentBack, "PLAN-NEW").step, planningProgress(sentBack, "PLAN-NEW").corrections], ["writing", 1]);
    assert.equal(planningProgress([...sentBack, ev("attempt.finished", "PLAN-NEW", "2026-11-02T12:03:00Z")], "PLAN-NEW").step, "checking");
  });

  it("names the plan waiting for review and its stories, and none once it is approved or answered otherwise (KT-742)", () => {
    const events = [{ type: "unit.decomposed", unit_id: "PLAN-1", payload: { children: [{ ref: "a", key: "WEB-1" }, { ref: "b", key: "WEB-2" }], plan_digest: `sha256:${"0".repeat(64)}` } }];
    assert.deepEqual([...(planInReview(events, () => false)?.keys ?? [])], ["WEB-1", "WEB-2"]);
    assert.equal(planInReview(events, (k) => k === "WEB-1"), null, "approved: its stories are the team's to send");
    assert.equal(planInReview([], () => false), null);
  });
});
