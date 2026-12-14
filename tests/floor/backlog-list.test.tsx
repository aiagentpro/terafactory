// and the Backlog tab lists the tracker's tickets grouped by
// epic, sprint or type, narrowed by search and quick views, says whether each
// is ready to send, and sends several at once with how many start now. The
// board's Backlog column shows the most urgent ten and links to the rest.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";
import {
  backlogGroups, DEFAULT_QUERY, groupsOffered, queryFrom, querySearch, quickCounts, readiness, sendsInBulk, startsNowText, topOfBacklog,
} from "../../floor-client/src/backlog.ts";
import { BacklogList } from "../../floor-client/src/components/BacklogList.tsx";
import { Board } from "../../floor-client/src/components/Board.tsx";
import { bulkSentText } from "../../floor-client/src/send-tickets.ts";
import { boardView } from "../../floor-client/src/board.ts";
import type { AvailableTicket } from "../../floor-client/src/api.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";

const LONG = "Users cannot find a past order from the account page, and support answers the same question daily.";
const t = (key: string, over: Partial<AvailableTicket> = {}): AvailableTicket => ({ key, title: `Title ${key}`, description: LONG, state: "To Do", labels: [], priority: 3, url: null, ...over });
const SEARCH = { key: "S-1", title: "Search", url: "https://jira.example.test/browse/S-1" };
const SPRINT8 = { id: "8", name: "Sprint 8", state: "active" as const };
const SPRINT9 = { id: "9", name: "Sprint 9", state: "future" as const };

const TICKETS: readonly AvailableTicket[] = [
  t("S-2", { epic: SEARCH, sprint: SPRINT8, type: { kind: "story", name: "Story" }, stated_criteria: 2, priority: 2 }),
  t("S-3", { epic: SEARCH, sprint: SPRINT9, type: { kind: "bug", name: "Bug" }, priority: 1 }),
  t("S-4", { epic: SEARCH, type: { kind: "story", name: "Story" }, blocked_by: ["S-2"] }),
  t("S-5", { type: { kind: "task", name: "Task" }, description: "Fix it", priority: null }),
  t("S-6", { type: { kind: "bug", name: "Bug" }, sprint: SPRINT8, labels: ["checkout"], priority: 4, updated_at: "2026-10-13T09:00:00Z" }),
];

describe("the backlog's view model (KT-497, KT-498)", () => {
  it("says whether each ticket is ready to send, and which go in a send of several", () => {
    assert.deepEqual(TICKETS.map(readiness), ["ready", "needs_criteria", "blocked", "thin", "needs_criteria"]);
    assert.equal(readiness(t("X", { ready: true })), "queued");
    assert.equal(readiness(t("X", { in_review: "PLAN-1", stated_criteria: 3 })), "review", "sent with its plan, never alone (KT-742)");
    assert.equal(sendsInBulk(t("X", { in_review: "PLAN-1", stated_criteria: 3 })), false);
    assert.equal(readiness(t("X", { draft: { kind: "failed", detail: "too vague", criteria: [], drafted_by: null } })), "finish");
    assert.deepEqual(TICKETS.filter(sendsInBulk).map((x) => x.key), ["S-2", "S-3", "S-5", "S-6"], "a blocked ticket is sent alone, by choice");
  });

  it("groups by epic with the most urgent epic first and the rest last, each with its readiness mix", () => {
    const groups = backlogGroups(TICKETS, DEFAULT_QUERY);
    assert.deepEqual(groups.map((g) => [g.title, g.key ?? null, g.tickets.map((x) => x.key)]), [["Search", "S-1", ["S-3", "S-2", "S-4"]], ["Not in an epic", null, ["S-6", "S-5"]]]);
    assert.deepEqual(groups[0]!.mix, { ready: 1, drafted: 1, held: 1 });
    assert.equal(groups[0]!.url, "https://jira.example.test/browse/S-1");
  });

  it("groups by sprint with the active one first, by type with bugs first, and sorts by update or key", () => {
    assert.deepEqual(backlogGroups(TICKETS, { ...DEFAULT_QUERY, group: "sprint" }).map((g) => [g.title, g.note ?? null]), [["Sprint 8", "Active"], ["Sprint 9", "Planned"], ["Not in a sprint", null]]);
    assert.deepEqual(backlogGroups(TICKETS, { ...DEFAULT_QUERY, group: "type" }).map((g) => g.title), ["Bugs", "Stories", "Tasks"]);
    assert.deepEqual(backlogGroups(TICKETS, { ...DEFAULT_QUERY, group: "none", sort: "updated" })[0]!.tickets[0]!.key, "S-6");
    assert.deepEqual(backlogGroups(TICKETS, { ...DEFAULT_QUERY, group: "none", sort: "key" })[0]!.tickets.map((x) => x.key), ["S-2", "S-3", "S-4", "S-5", "S-6"]);
    // A plan's stories carry no priority: epics follow their first story's key, ascending, whatever their titles.
    const plan = [t("P-6", { priority: null, epic: { key: "PLAN:pipeline", title: "Pipeline and filters" } }), t("P-7", { priority: null, epic: { key: "PLAN:pipeline", title: "Pipeline and filters" } }), t("P-3", { priority: null, epic: { key: "PLAN:profiles", title: "Prospect profiles" } }), t("P-10", { priority: null, epic: { key: "PLAN:profiles", title: "Prospect profiles" } }), t("P-2", { priority: null, epic: { key: "PLAN:profiles", title: "Prospect profiles" } })];
    assert.deepEqual(backlogGroups(plan, DEFAULT_QUERY).map((g) => [g.title, g.tickets.map((x) => x.key)]), [["Prospect profiles", ["P-2", "P-3", "P-10"]], ["Pipeline and filters", ["P-6", "P-7"]]]);
  });

  it("narrows by quick view and search, and counts each view under the search", () => {
    const keys = (q: Partial<typeof DEFAULT_QUERY>) => backlogGroups(TICKETS, { ...DEFAULT_QUERY, group: "none", ...q }).flatMap((g) => g.tickets.map((x) => x.key));
    assert.deepEqual(keys({ quick: "sprint" }), ["S-2", "S-6"]);
    assert.deepEqual(keys({ quick: "bugs" }), ["S-3", "S-6"]);
    assert.deepEqual(keys({ quick: "ready" }), ["S-2"]);
    assert.deepEqual(keys({ quick: "blocked" }), ["S-4"]);
    assert.deepEqual(keys({ q: "checkout" }), ["S-6"], "labels are searched");
    assert.deepEqual(keys({ q: "search s-4" }), ["S-4"], "every word must match: epic title and key");
    assert.deepEqual(quickCounts(TICKETS, ""), { all: 5, sprint: 2, bugs: 2, ready: 1, blocked: 1 });
    assert.deepEqual(quickCounts(TICKETS, "sprint 8"), { all: 2, sprint: 2, bugs: 1, ready: 1, blocked: 0 });
  });

  it("offers only the groupings the tracker gave data for", () => {
    assert.deepEqual(groupsOffered(TICKETS), ["epic", "sprint", "type", "none"]);
    assert.deepEqual(groupsOffered([t("K-1")]), ["none"], "a kanban.md ticket has no epic, sprint or type");
  });

  it("keeps the view in the URL, naming only what differs, and ignores anything it does not know", () => {
    assert.equal(querySearch(DEFAULT_QUERY), "");
    const q = { q: "checkout", quick: "bugs" as const, group: "sprint" as const, sort: "updated" as const };
    assert.equal(querySearch(q), "?q=checkout&view=bugs&group=sprint&sort=updated");
    assert.deepEqual(queryFrom(querySearch(q)), q);
    assert.deepEqual(queryFrom("?view=everything&group=planet&sort=random"), DEFAULT_QUERY);
  });

  it("says how many of those selected start now under the organization's limit, and nothing without a worker queue", () => {
    assert.equal(startsNowText(3, undefined), null);
    assert.equal(startsNowText(1, 2), "It can start now");
    assert.equal(startsNowText(2, 2), "All 2 can start now");
    assert.equal(startsNowText(5, 2), "2 can start now, the other 3 queue for a worker");
    assert.equal(startsNowText(4, 0), "No room to start more now: they queue for a worker");
  });

  it("says what a send of several did, naming any that need a person", () => {
    assert.equal(bulkSentText({ started: ["A-1"], drafting: ["A-2", "A-3"], person: [], failed: [] }), "Sent 3 to the factory. 2 get their criteria drafted first.");
    assert.equal(bulkSentText({ started: [], drafting: [], person: ["A-4"], failed: ["A-5"] }), "Sent 0 to the factory. A-4 need criteria written by a person: send it alone. A-5 could not be sent: try it again.");
  });
});

describe("the Backlog tab and the board's Backlog column (KT-497, KT-498)", () => {
  it("draws groups with their epic link and mix, rows with type, readiness and Send, and quick views with counts", () => {
    const html = renderToString(<BacklogList tickets={TICKETS} onSend={() => undefined} onSendMany={async () => undefined} jobs={{ running: [], queued: [], free: 2 }} />);
    assert.match(html, /<span class="bgroup__title">Search<\/span>/);
    assert.match(html, /<a href="\/epics\/S-1" class="bgroup__open" title="Open the epic Search">Open the epic<\/a>/, "the epic group opens its page, which links to the tracker");
    assert.match(html, /<a href="\/tickets\/S-2" class="ticket-key ticket-key--link brow__key"/, "a key opens its story");
    assert.match(html, /aria-label="1 ready, 1 get criteria drafted on send, 1 held"/);
    assert.match(html, /class="tmark tmark--bug"/);
    assert.match(html, /<span class="rd rd--ready" title="States 2 acceptance criteria">Ready<\/span>/);
    assert.match(html, /Blocked by S-2/);
    assert.match(html, /Select 2 to send/, "the epic's sendable tickets, not the blocked one");
    assert.match(html, /Current sprint<span class="quick__count">2<\/span>/);
    assert.match(html, /aria-label="Select S-2"/);
  });

  it("reads only, with no checkbox or Send, for a viewer who may not send", () => {
    const html = renderToString(<BacklogList tickets={TICKETS} />);
    assert.doesNotMatch(html, /type="checkbox"|class="brow__send"|Select \d+ to send/);
  });

  it("shows what a send of several is doing", () => {
    assert.match(renderToString(<BacklogList tickets={TICKETS} sending={{ kind: "sending", done: 1, of: 4 }} />), /Sending 2 of 4 to the factory/);
    assert.match(renderToString(<BacklogList tickets={TICKETS} sending={{ kind: "done", ok: false, text: "A-4 need criteria" }} />), /sendbar__text--warn" role="status">A-4 need criteria/);
  });

  it("shows the board's ten most urgent and links to the rest", () => {
    const many = Array.from({ length: 14 }, (_, i) => t(`M-${i + 1}`, { priority: 14 - i }));
    const html = renderToString(<Board view={boardView(projectFactoryState([], { now: new Date("2026-10-13T12:00:00Z") }))} waiting={many} />);
    assert.match(html, /<span class="column__count"[^>]*>14<\/span>/, "the count is every waiting ticket");
    assert.equal((html.match(/card--available/g) ?? []).length, 10);
    assert.match(html, /M-14/, "the most urgent is shown");
    assert.doesNotMatch(html, />M-1</, "the least urgent waits in the tab");
    assert.match(html, /See all 14 in Backlog/);
    assert.deepEqual(topOfBacklog(many, 2).map((x) => x.key), ["M-14", "M-13"]);
  });
});

describe("staged work with no registered grouping (ADR-121 D5)", () => {
  it("is grouped as the rest of the work, offers no extra control and draws no chip", () => {
    const staged = [t("W-1", { work: { kind: "stage", step: 1 } }), t("W-2", { priority: 1 })];
    assert.deepEqual(backlogGroups(staged, { ...DEFAULT_QUERY, group: "work" }).map((g) => [g.title, g.tickets.map((x) => x.key)]), [["Maintenance", ["W-2", "W-1"]]]);
    const html = renderToString(<BacklogList tickets={staged} onSend={() => undefined} onSendMany={async () => undefined} />);
    assert.doesNotMatch(html, /Modernisation|Step 1/);
  });
});
