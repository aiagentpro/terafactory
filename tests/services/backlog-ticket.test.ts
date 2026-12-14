// a backlog ticket carries the tracker's type, epic and
// sprint, the blockers that still hold it by WORKFLOW.md's terminal states,
// and how many acceptance criteria its description states, read before the
// floor cuts the description for the card.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { availableTicket } from "../../cli/src/services/backlog.ts";

const base = { key: "T-1", title: "Search", description: null, state: "To Do", labels: [], priority: 3, url: null };

describe("a backlog ticket from the tracker's issue (KT-496, KT-498)", () => {
  it("keeps type, epic, sprint and when it was updated, and leaves out what the tracker did not say", () => {
    const t = availableTicket({ ...base, updated_at: "2026-10-13T10:00:00Z", type: { kind: "bug", name: "Bug" }, epic: { key: "T-0", title: "Search", url: null }, sprint: { id: "8", name: "Sprint 8", state: "active" } });
    assert.deepEqual([t.type, t.epic, t.sprint, t.updated_at], [{ kind: "bug", name: "Bug" }, { key: "T-0", title: "Search", url: null }, { id: "8", name: "Sprint 8", state: "active" }, "2026-10-13T10:00:00Z"]);
    assert.deepEqual(Object.keys(availableTicket(base)).sort(), ["description", "key", "labels", "priority", "state", "title", "url"]);
  });

  it("names only the blockers not in a terminal state, as the loop reads them", () => {
    const t = availableTicket({ ...base, blocked_by: ["T-2", "T-3", "T-4"], blocker_states: { "T-2": "Done", "T-3": "In Progress" } }, ["Done", "Closed"]);
    assert.deepEqual(t.blocked_by, ["T-3", "T-4"], "a blocker whose state is unknown still holds it");
    assert.equal(availableTicket({ ...base, blocked_by: ["T-2"], blocker_states: { "T-2": "closed" } }, ["Done", "Closed"]).blocked_by, undefined);
    // ADR-097: a blocker its tracker counts done by category releases the ticket, whatever its status is called.
    assert.equal(availableTicket({ ...base, blocked_by: ["T-2"], blocker_states: { "T-2": "Won't Do" }, blocker_done: ["T-2"] }, ["Done"]).blocked_by, undefined);
  });

  it("counts the AC lines its description states, and none for prose", () => {
    const stated = availableTicket({ ...base, description: "Why it matters.\nAC-1: given a query, when searching, then results show (check: test.unit::finds).\nAC-2: given none, when searching, then empty (check: holdout)" });
    assert.equal(stated.stated_criteria, 2);
    assert.equal(availableTicket({ ...base, description: "Make search better." }).stated_criteria, undefined);
  });
});
