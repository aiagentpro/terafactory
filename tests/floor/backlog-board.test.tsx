// and on the page: tickets waiting in the tracker show in
// Backlog, can be dragged onto Planned or sent with a button, and only when
// the viewer may enter work and the view is live. A floor with no units but
// waiting tickets shows the board, not the empty state.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { renderToString } from "preact-render-to-string";

import { boardView, intakeNotice } from "../../floor-client/src/board.ts";
import { AvailableCard, Board, summaryOf } from "../../floor-client/src/components/Board.tsx";
import { FloorView } from "../../floor-client/src/components/App.tsx";
import type { AvailableTicket, Me } from "../../floor-client/src/api.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";

const TICKET: AvailableTicket = { key: "DEMO-2", title: "Keep a local write queue", description: "Implement FR-1 in src/queue.ts.\nDone when AC-1 is covered.", state: "Backlog", labels: ["sync"], priority: 2, url: null };
const ALLOWED = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true, send_backlog: true, connect: true };
const EMPTY: FactoryState = projectFactoryState([], { now: new Date("2026-09-26T12:00:00.000Z") });

describe("the backlog on the board", () => {
  it("shows a waiting ticket in Backlog, draggable, with a Send to factory button and the first line of its description", () => {
    const html = renderToString(<Board view={boardView(EMPTY)} allowed={ALLOWED} waiting={[TICKET]} onTake={() => undefined} />);
    assert.match(html, /<h2>Backlog<\/h2><span class="column__count" title="0 on the line, 1 waiting in the tracker">1<\/span>/, "Backlog counts the tickets waiting in the tracker");
    assert.match(html, /draggable="true"/);
    assert.match(html, />Send to factory</);
    assert.match(html, /Implement FR-1 in src\/queue\.ts\./);
    assert.doesNotMatch(html, /Done when AC-1/, "only the first line of the description shows on the card");
    assert.match(html, /Drop a ticket here to start it/, "Planned is the drop target");
  });

  it("summarises a ticket by its first line that says something, never a markdown heading or markup (the first line was \"### Context\")", () => {
    const ticket = { ...TICKET, description: "### Context\n\n**Talk** to [ten companies](https://example.test) first.\nThen more." };
    const html = renderToString(<Board view={boardView(EMPTY)} allowed={ALLOWED} waiting={[ticket]} onTake={() => undefined} />);
    assert.match(html, /Talk to ten companies first\./);
    assert.doesNotMatch(html, /### Context|\*\*|\]\(/);
    assert.equal(summaryOf("## Only a heading"), null);
    assert.equal(summaryOf("- a list item"), "a list item");
  });

  it("offers no drag and no button to a viewer who may not send backlog tickets, or while the view is paused", () => {
    for (const html of [
      renderToString(<Board view={boardView(EMPTY)} allowed={{ ...ALLOWED, send_backlog: false }} waiting={[TICKET]} onTake={() => undefined} />),
      renderToString(<Board view={boardView(EMPTY)} allowed={ALLOWED} paused waiting={[TICKET]} onTake={() => undefined} />),
    ]) {
      assert.match(html, /Keep a local write queue/, "the ticket is still shown");
      assert.doesNotMatch(html, /Send to factory|Drop a ticket here/);
      assert.match(html, /draggable="false"/);
    }
  });

  it("marks a Ready card as picked up by the next pass, with nothing to drag or send", () => {
    const html = renderToString(<Board view={boardView(EMPTY)} allowed={ALLOWED} waiting={[{ ...TICKET, key: "DEMO-1", ready: true }]} onTake={() => undefined} />);
    assert.match(html, /Ready: the next pass picks it up/);
    assert.doesNotMatch(html, /Send to factory/);
    assert.match(html, /draggable="false"/);
  });

  it("points a story of a plan waiting for review to the review, never to a second Send (KT-742)", () => {
    const html = renderToString(<AvailableCard ticket={{ ...TICKET, in_review: "PLAN-1" }} onTake={() => undefined} />);
    assert.doesNotMatch(html, /Send to factory/);
    assert.match(html, /<a href="\/"[^>]*class="card__take"[^>]*>Review the plan/);
    assert.match(html, /draggable="false"/);
  });

  it("sends the ticket's key when its button is pressed", () => {
    const taken: string[] = [];
    const card = AvailableCard({ ticket: TICKET, onTake: (k) => taken.push(k) });
    const button = (card.props.children as { props?: { class?: string; onClick?: () => void } }[]).find((c) => c?.props?.class?.includes("card__take"));
    button!.props!.onClick!();
    assert.deepEqual(taken, ["DEMO-2"]);
  });

  it("shows the board, not the empty state, when no unit is on the line but tickets are waiting", () => {
    const me: Me = { id: "op", roles: ["admin", "engineering_lead"], provider: "local", actions: ALLOWED, work_entry: "tracker" };
    const feed = { kind: "live" as const, view: EMPTY, receivedAt: Date.parse("2026-09-26T12:00:00.000Z") };
    const waiting = renderToString(<FloorView feed={feed} me={me} now={feed.receivedAt} backlog={{ kind: "ok", tickets: [TICKET] }} />);
    assert.doesNotMatch(waiting, /<h2>No work on the line yet<\/h2>/);
    assert.match(waiting, /DEMO-2/);
    const notSetUp = renderToString(<FloorView feed={feed} me={me} now={feed.receivedAt} backlog={{ kind: "not_set_up", detail: "Set tracker.backlog_states in WORKFLOW.md to show the tickets waiting to be built." }} />);
    assert.match(notSetUp, /<h2>No work on the line yet<\/h2>/);
    assert.match(notSetUp, /Set tracker\.backlog_states in WORKFLOW\.md/);
    assert.match(notSetUp, /<a href="\/connections"[^>]*>Open Connections<\/a>/, "the way to set it up is one click away (KT-436)");
  });

  it("says so when the tracker did not answer and the backlog is its last good one (KT-415)", () => {
    const me: Me = { id: "op", roles: ["admin", "engineering_lead"], provider: "local", actions: ALLOWED, work_entry: "tracker" };
    const feed = { kind: "live" as const, view: EMPTY, receivedAt: Date.parse("2026-09-26T12:00:00.000Z") };
    const html = renderToString(<FloorView feed={feed} me={me} now={feed.receivedAt} backlog={{ kind: "ok", tickets: [TICKET], stale: { age_ms: 180_000, detail: "jira did not answer" } }} />);
    assert.match(html, /DEMO-2/, "the last good tickets still show");
    assert.match(html, /The tracker did not answer, so this backlog is from 3 min ago: jira did not answer/);
    assert.doesNotMatch(renderToString(<FloorView feed={feed} me={me} now={feed.receivedAt} backlog={{ kind: "ok", tickets: [TICKET] }} />), /did not answer/);
  });
});

describe("the notice after a ticket is taken in follows its unit (KT-149)", () => {
  const taken = { key: "DEMO-2", ok: true } as const;

  it("says the next pass picks the ticket up until its unit exists, then that it is on the line while it is worked on", () => {
    assert.equal(intakeNotice(taken, undefined), "DEMO-2 is on the line; the next pass picks it up.");
    for (const state of ["queued", "planned", "building", "verifying"]) assert.equal(intakeNotice(taken, state), "DEMO-2 is on the line.");
  });

  it("clears once the unit is certified, released, halted or superseded", () => {
    for (const state of ["certified", "releasing", "released", "halted", "superseded"]) assert.equal(intakeNotice(taken, state), null, state);
  });

  it("keeps a refusal visible, and shows nothing before any intake", () => {
    assert.equal(intakeNotice({ key: "DEMO-3", ok: false, detail: "already on the line" }, undefined), "DEMO-3 was not taken: already on the line");
    assert.equal(intakeNotice(null, undefined), null);
  });
});
