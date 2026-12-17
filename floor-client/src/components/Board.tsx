// The Floor board: station columns of unit cards,
// the policy gate between Testing and Certified, and the andon lane
// under the board. Every state carries a mark, a word and a colour.

import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { AvailableTicket, FleetJobs } from "../api.ts";
import { agentName, approvalText, BOARD_STATIONS, checkAgainLabel, GATE_AFTER, haltText, queueText, sourceLabel, spentText, type BoardView, type CardView, type CheckMark } from "../board.ts";
import { topOfBacklog } from "../backlog.ts";
import { agentColour } from "../tokens.ts";
import { ActionButton, NOTHING_ALLOWED, recoveryOptionCount, type Allowed } from "./Controls.tsx";
import { at } from "../base.ts";
import { navigate } from "../router.ts";
import { Icon } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { META_LINE } from "../ticket-detail.ts";
import { reasonWords } from "../../../cli/src/certify/reason-words.ts";

const CHECK_MARK: Readonly<Record<CheckMark["outcome"], { glyph: string; word: string }>> = {
  PASS: { glyph: "✓", word: "Passed" },
  FAIL: { glyph: "✕", word: "Failed" },
  INCONCLUSIVE: { glyph: "?", word: "Unclear" },
  NOT_RUN: { glyph: "–", word: "Not run" },
};

function initials(agent: string): string {
  const parts = agent.split(/[-_\s]+/).filter(Boolean);
  return (parts.length > 1 ? parts[0]![0]! + parts[1]![0]! : agent.slice(0, 2)).toUpperCase();
}

export function AgentBadge({ agent, size = 18 }: { agent: string; size?: number }): JSX.Element {
  return (
    <span class="agent-badge" style={{ width: `${size}px`, height: `${size}px`, background: agentColour(agent), fontSize: `${Math.round(size * 0.42)}px` }} aria-hidden="true">
      {initials(agent)}
    </span>
  );
}

function Checks({ checks }: { checks: readonly CheckMark[] }): JSX.Element | null {
  if (checks.length === 0) return null;
  const passed = checks.filter((c) => c.outcome === "PASS").length;
  return (
    <span class="checks-row">
    <ul class="checks" aria-label="Checks">
      {checks.map((c) => (
        <li key={c.gate} class={`check check--${c.outcome.toLowerCase()}`} title={`${c.gate}: ${CHECK_MARK[c.outcome].word}`}>
          <span aria-hidden="true">{CHECK_MARK[c.outcome].glyph}</span>
          <span class="visually-hidden">{`${c.gate}: ${CHECK_MARK[c.outcome].word}`}</span>
        </li>
      ))}
    </ul>
    <span class="checks__sum" aria-hidden="true">{`${passed}/${checks.length}`}</span>
    </span>
  );
}

/**
 * The ticket's key, which is itself the link to the ticket in its tracker
 * whenever intake recorded one, so the ticket is one click from anywhere the
 * floor shows the unit (FR-FLOOR-01). Drawn above the card's own link; a link
 * that is not a web address leaves the key as text.
 */
export function TicketKey({ unitId, source, url, tracker }: { unitId: string; source: string | null; url?: string | null | undefined; tracker?: string }): JSX.Element {
  const label = tracker ?? sourceLabel(source);
  if (!label || !url || !/^https?:\/\//.test(url)) return <span class="ticket-key" {...(label ? { title: `From ${label}` } : {})}>{unitId}</span>;
  return (
    <a class="ticket-key ticket-key--link" href={url} target="_blank" rel="noreferrer" title={`Open ${unitId} in ${label}`}>
      {unitId}<Icon name="external" size={11} /><span class="visually-hidden">{`: open ${unitId} in ${label}, in a new tab`}</span>
    </a>
  );
}

/** The first line of a ticket's description that says something: markdown headings, rules and markup dropped. */
export function summaryOf(description: string | null): string | null {
  // The factory's own lines (Parent, Epic, Files, Blocked by) say nothing of what the ticket is.
  const line = (description ?? "").split("\n").map((l) => l.trim()).find((l) => l !== "" && !/^(#{1,6}\s|[-*_]{3,}$|```)/.test(l) && !META_LINE.test(l));
  if (!line) return null;
  return line.replace(/^[-*+]\s+|^\d+\.\s+|^>\s*/, "").replace(/\*\*|__|`/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

export function Card({ card, lineStopped = false, jobs }: { card: CardView; lineStopped?: boolean; jobs?: FleetJobs | undefined }): JSX.Element {
  const waiting = card.blockedBy.length > 0;
  // The certifier signs a hold as well as a pass: a held card says so, so "Signed" never reads as approved.
  const held = card.heldReasons.length > 0;
  const href = `/units/${encodeURIComponent(card.unitId)}`;
  // The whole card opens the unit; the ticket chip is its own link above it, since one link cannot hold another.
  return (
    <div class={`card${card.signed && !held ? " card--signed" : ""}${held ? " card--held" : ""}${waiting ? " card--waiting" : ""}`}>
      <a class="card__open" href={at(href)} onClick={(e) => navigate(e as unknown as MouseEvent, href)}><span class="visually-hidden">{`Open ${card.unitId}${card.title ? `: ${card.title}` : ""}`}</span></a>
      <span class="card__top">
        <TicketKey unitId={card.unitId} source={card.source} url={card.ticketUrl} />
        <span class="card__seals">
          {card.signed && (held ? <span class="seal seal--held" title="The hold is signed and kept in Signed history">Held, signed</span> : <span class="seal">Signed</span>)}
          {!card.signed && card.certificateId !== null && <span class="seal seal--unsigned">Unsigned</span>}
          {/* A certified merge is the expected end and reads beside its pull request; one that was not certified is a warning, so it stays up here. */}
          {card.merged && !card.merged.certified && <span class="seal seal--held" title={card.merged.factory ? "Merged by the factory" : `Merged outside the factory${card.merged.by ? ` by ${card.merged.by}` : ""}`}>Merged, not certified</span>}
        </span>
      </span>
      {card.title && <span class="card__title">{card.title}</span>}
      {(card.agent || card.inspector) && (
        <span class="card__crew">
          {card.agent && <span class="card__agent" title={`${agentName(card.agent)} built it`}><AgentBadge agent={card.agent} /><span>{agentName(card.agent)}</span>{card.inspector && <span class="card__role">builder</span>}</span>}
          {card.inspector && <span class="card__agent" title={`${agentName(card.inspector)} inspected it independently`}><AgentBadge agent={card.inspector} /><span>{agentName(card.inspector)}</span><span class="card__role">inspector</span></span>}
          {card.attempts > 1 && <span class="card__attempts" title="Attempts the builder took">{`${card.attempts} attempts`}</span>}
        </span>
      )}
      {card.certifyingSigned
        ? <span class="card__route card__queue" title="Every sign-off its hold waited for is recorded">Signed: certifying the checked commit</span>
        : card.queued
        ? <span class="card__route card__queue" title="Why it has not started yet">{queueText(card, lineStopped, jobs)}</span>
        // A finished unit's routing is in its record; the card keeps the line for work still moving.
        : !DONE_STATIONS.has(card.station) && <span class="card__route" title="Why this agent: the unit's routing decision">{card.routing ?? (card.agent ? "Agent set in policy" : "Routing: not recorded yet")}</span>}
      {waiting && <span class="card__wait">{`Waits on ${card.blockedBy.join(", ")}`}</span>}
      {card.heldReasons.length > 0 && <span class="card__held">{`Not certified: ${reasonWords(card.heldReasons[0]!, true)}`}{card.heldReasons.length > 1 ? ` (and ${card.heldReasons.length - 1} more)` : ""}</span>}
      {card.planProgress && (
        <span class="card__plan" title="The builder's own plan for this attempt">
          <span class="card__plan-bar" aria-hidden="true"><span style={`width:${Math.round((100 * card.planProgress.done) / card.planProgress.total)}%`} /></span>
          <span>{`${card.planProgress.done} of ${card.planProgress.total} steps`}</span>
        </span>
      )}
      {card.activity && <span class="card__activity" title={card.activity}><span class="card__activity-text">{card.activity}</span><span class="caret" aria-hidden="true" /></span>}
      <span class="card__bottom">
        <Checks checks={card.checks} />
        {card.prNumber !== null && <span class="card__muted">{`PR #${card.prNumber}`}{card.merged?.certified && <span class="card__merged" title={card.merged.factory ? "Merged by the factory" : `Merged outside the factory${card.merged.by ? ` by ${card.merged.by}` : ""}`}> merged</span>}</span>}
        {card.prNumber === null && card.merged?.certified && <span class="card__muted card__merged">Merged</span>}
        {spentText(card.costUsd, card.tokens, true) && <span class="card__muted">{spentText(card.costUsd, card.tokens, true)}</span>}
      </span>
    </div>
  );
}

// Stations a unit has finished moving through.
const DONE_STATIONS: ReadonlySet<CardView["station"]> = new Set(["Certified", "Releasing"]);

// The board's Backlog column shows this many of the most urgent waiting tickets; the Backlog tab lists them all.
const BOARD_BACKLOG_SHOWN = 10;

/** The MIME type a dragged backlog ticket carries; only the Planned column accepts it. */
export const TICKET_DRAG_TYPE = "application/x-terafactory-ticket";

/**
 * A tracker ticket waiting to be taken: drag it onto Planned, or
 * press Send to factory. Once sent, it shows in Planned while its
 * criteria are drafted, or back here with why when a person must finish them.
 */
export function AvailableCard({ ticket, onTake: offered, onFinish }: { ticket: AvailableTicket; onTake?: ((key: string) => void) | undefined; onFinish?: ((ticket: AvailableTicket) => void) | undefined }): JSX.Element {
  const summary = summaryOf(ticket.description);
  const draft = ticket.draft;
  const onTake = ticket.ready || draft || ticket.in_review ? undefined : offered;
  return (
    <div
      class={`card card--available${onTake ? " card--draggable" : ""}`}
      draggable={onTake !== undefined}
      onDragStart={(e) => {
        e.dataTransfer?.setData(TICKET_DRAG_TYPE, ticket.key);
        e.dataTransfer?.setData("text/plain", ticket.key);
      }}
    >
      <span class="card__top">
        <TicketKey unitId={ticket.key} source={null} tracker="the tracker" url={ticket.url} />
        <span class="chip chip--state">{ticket.state}</span>
      </span>
      <Link class="card__title card__title--link" href={`/tickets/${encodeURIComponent(ticket.key)}`}>{ticket.title}</Link>
      {summary && <span class="card__muted card__summary">{summary}</span>}
      {ticket.ready && <span class="card__muted">Ready: the next pass picks it up</span>}
      {draft?.kind === "drafting" && <span class="card__muted" role="status" aria-busy="true">Drafting its acceptance criteria; it starts once they carry every one the ticket states.</span>}
      {draft?.kind === "failed" && <span class="card__held">{`Not started: ${draft.detail}`}</span>}
      {draft?.kind === "failed" && offered && onFinish && <button type="button" class="link-button card__take" onClick={() => onFinish(ticket)}>Finish its criteria</button>}
      {onTake && <button type="button" class="card__take" onClick={() => onTake(ticket.key)}>Send to factory<Icon name="arrow" size={12} /></button>}
      {ticket.in_review && offered && <Link class="card__take" href="/">Review the plan<Icon name="arrow" size={12} /></Link>}
    </div>
  );
}

// What an empty station says, so a blank column reads as a state rather than a missing view.
const EMPTY_COLUMN: Readonly<Partial<Record<CardView["station"], string>>> = {
  Backlog: "Nothing waiting", Planned: "Nothing planned", Building: "Nothing building", Testing: "Nothing being tested", Certified: "Nothing certified yet", Releasing: "Nothing releasing",
};

function Column({ col, waiting = [], waitingTotal = waiting.length, onTake, onFinish, lineStopped = false, jobs }: { col: BoardView["columns"][number]; waiting?: readonly AvailableTicket[]; /** All the tickets waiting, when the column shows only the first of them. */ waitingTotal?: number; onTake?: ((key: string) => void) | undefined; onFinish?: ((ticket: AvailableTicket) => void) | undefined; lineStopped?: boolean; jobs?: FleetJobs | undefined }): JSX.Element {
  const [over, setOver] = useState(false);
  // Work is handed to the factory by dropping it where planning starts.
  const dropTarget = onTake !== undefined && col.station === "Planned";
  const pending = col.station === "Planned" ? "drafting criteria" : "waiting in the tracker";
  // Backlog counts the tickets waiting in it, so the number matches what the column shows.
  const count = col.cards.length + waitingTotal;
  const empty = count === 0 && !dropTarget ? EMPTY_COLUMN[col.station] : undefined;
  const accepts = (e: DragEvent) => dropTarget && (e.dataTransfer?.types ?? []).includes(TICKET_DRAG_TYPE);
  return (
    <section
      class={`column${dropTarget ? " column--drop" : ""}${over ? " column--over" : ""}`}
      aria-label={`${col.station}, ${col.cards.length} units${waiting.length > 0 ? `, ${waiting.length} ${pending}` : ""}`}
      onDragOver={(e) => { if (accepts(e)) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const key = e.dataTransfer?.getData(TICKET_DRAG_TYPE);
        if (dropTarget && key) { e.preventDefault(); onTake!(key); }
      }}
    >
      <header class="column__head">
        <h2>{col.station}</h2>
        <span class="column__count" title={waiting.length > 0 ? `${col.cards.length} on the line, ${waiting.length} ${pending}` : undefined}>{count}</span>
        {waiting.length > 0 && col.cards.length > 0 && <span class="column__waiting">{`${waiting.length} ${col.station === "Planned" ? "drafting" : "in the tracker"}`}</span>}
        {col.limit !== null && <span class={`wip${col.full ? " wip--full" : ""}`} title={col.full ? "Work-in-progress limit reached" : "Work in progress"}>{`${col.active} / ${col.limit}`}<span class="visually-hidden">{col.full ? " in progress, limit reached" : " in progress"}</span></span>}
      </header>
      <div class="column__cards">
        {col.cards.map((c) => <Card key={c.unitId} card={c} lineStopped={lineStopped} jobs={jobs} />)}
        {waiting.length > 0 && col.cards.length > 0 && <p class="column__subhead">{col.station === "Planned" ? "Drafting criteria" : "Waiting in the tracker"}</p>}
        {empty && <p class="column__empty">{empty}</p>}
        {waiting.map((t) => <AvailableCard key={`available-${t.key}`} ticket={t} onTake={onTake} onFinish={onFinish} />)}
        {waitingTotal > waiting.length && <Link class="column__more" href="/floor/backlog">{`See all ${waitingTotal} in Backlog`}</Link>}
        {dropTarget && <p class="column__drop-hint">Drop a ticket here to start it</p>}
      </div>
    </section>
  );
}

/** The policy gate between Testing and Certified: what it passed and held in the last day; opens the policy it enforces. */
function Gate({ gate }: { gate: BoardView["gate"] }): JSX.Element {
  return (
    <Link class="gate" href="/floor/policy" title={`The policy gate${gate.policy ? ` (policy ${gate.policy})` : ""}: ${gate.passed} certified and ${gate.held} held in the last 24 hours. Open the policy.`} aria-label={`Policy gate: ${gate.passed} certified and ${gate.held} held in the last 24 hours. Open the policy.`}>
      <Icon name="shield" size={18} class="gate__icon" />
      <span class="gate__name">Policy gate</span>
      <span class="gate__rail" aria-hidden="true"></span>
      <span class="gate__count gate__count--pass">{gate.passed}</span>
      <span class="gate__label">certified</span>
      <span class={`gate__count gate__count--held${gate.held > 0 ? " gate__count--stopped" : ""}`}>{gate.held}</span>
      <span class="gate__label">held</span>
      <span class="gate__when">24 h</span>
    </Link>
  );
}

/**
 * A stopped unit on the board: what stopped and one next step. The first
 * recovery the stop names is a button; every option, including the ones
 * that need typing, is on the unit page, so the lane stays scannable.
 */
// A first change's one recovery besides its merge: certification run again, under the rules as they are now (ADR-112).
const CHECK_AGAIN: readonly string[] = ["repair_environment"];

function AndonCard({ card, allowed, paused }: { card: CardView; allowed: Allowed; paused: boolean }): JSX.Element {
  const halt = card.halt;
  const page = `/units/${encodeURIComponent(card.unitId)}`;
  // Supersede needs the new revision's commit typed, so it is never the one-click step.
  // A stop for an answer has no one-click step: the answer is typed on the unit page, and it re-plans the unit itself.
  const asked = halt?.question !== undefined;
  // A first change is merged, not repaired: its one step on the card is the merge (ADR-110).
  const firstChange = halt?.first_change === true && allowed.configure === true;
  const next = allowed.recover && !asked && !firstChange ? halt?.recovery_actions.find((a) => a !== "supersede_revision") : undefined;
  const options = halt ? recoveryOptionCount(halt.first_change ? halt.recovery_actions.filter((a) => CHECK_AGAIN.includes(a)) : halt.recovery_actions, halt.halt_code, allowed, asked, halt.first_change === true || halt.merge_here === true) : 0;
  return (
    <div class="andon-card">
      <span class="andon-card__top"><TicketKey unitId={card.unitId} source={card.source} url={card.ticketUrl} /><span class="andon-card__stopped">{asked ? "Needs an answer" : "Stopped"}</span></span>
      <a class="andon-card__link" href={at(`/units/${encodeURIComponent(card.unitId)}`)} onClick={(e) => navigate(e as unknown as MouseEvent, `/units/${encodeURIComponent(card.unitId)}`)}>
        {card.title && <span class="card__title">{card.title}</span>}
        {/* A halted unit whose unit.halted event is not on record yet still shows as stopped, without a cause. */}
        <span class="andon-card__why">{halt ? haltText(halt) : "Stopped; the cause is not recorded yet"}</span>
      </a>
      {card.agentOutput.length > 0 && (
        <div class="andon-card__output">
          <span class="andon-card__output-label">{`${card.agent ?? "The agent"} said`}</span>
          <pre class="andon-card__output-text">{card.agentOutput.join("\n")}</pre>
        </div>
      )}
      {halt && (
        <div class="andon-card__next">
          {next && <ActionButton label={checkAgainLabel(next, halt.halt_code)} request={{ kind: "recover", unit_id: card.unitId, action: next }} paused={paused} />}
          {firstChange && <a class="action__button action__button--primary" href={at(`${page}#recover`)} onClick={(e) => navigate(e as unknown as MouseEvent, `${page}#recover`)}>Review and merge</a>}
          <a class="andon-card__more" href={at(`${page}#recover`)} onClick={(e) => navigate(e as unknown as MouseEvent, `${page}#recover`)}>
            {asked && allowed.add_work ? "Answer →" : options > (next ? 1 : 0) ? `All options (${options}) →` : "Details →"}
          </a>
        </div>
      )}
    </div>
  );
}

/** A change held only for a signature: who it waits for, and the way to the Sign button. Not a stop. */
function ApprovalCard({ card }: { card: CardView }): JSX.Element {
  const page = `/units/${encodeURIComponent(card.unitId)}#sign`;
  return (
    <div class="approval-card">
      <span class="andon-card__top"><TicketKey unitId={card.unitId} source={card.source} url={card.ticketUrl} /><span class="approval-card__tag">Awaiting approval</span></span>
      {card.title && <span class="card__title">{card.title}</span>}
      <span class="approval-card__why">{approvalText(card.awaitingApproval ?? [])}</span>
      <a class="andon-card__more" href={at(page)} onClick={(e) => navigate(e as unknown as MouseEvent, page)}>Review and sign →</a>
    </div>
  );
}

export function Board({ view, allowed = NOTHING_ALLOWED, paused = false, waiting = [], onTake, onFinish, lineRunning, jobs, only }: {
  view: BoardView; allowed?: Allowed; paused?: boolean;
  /** On the platform, the tickets its workers hold and those queued for one, which cards waiting to start name. */
  jobs?: FleetJobs | undefined;
  /** Only these stations, without the policy gate: the Backlog view's Backlog and Planned. */
  only?: readonly string[] | undefined;
  /** Whether the line's loop runs now; false says so on every card still waiting to start. */
  lineRunning?: boolean | undefined;
  /** Tickets in the tracker's backlog states, shown in Backlog. */
  waiting?: readonly AvailableTicket[];
  /** Takes a ticket into the factory; absent when the viewer may not, or the view is paused. */
  onTake?: ((key: string) => void) | undefined;
  /** Opens a ticket whose drafted criteria a person must finish. */
  onFinish?: ((ticket: AvailableTicket) => void) | undefined;
}): JSX.Element {
  const cells: JSX.Element[] = [];
  const andonCells: JSX.Element[] = [];
  const take = allowed.send_backlog && !paused ? onTake : undefined;
  const columns = only ? view.columns.filter((c) => only.includes(c.station)) : view.columns;
  for (const col of columns) {
    // A ticket whose criteria are being drafted has been sent: it shows where planning starts.
    const shown = col.station === "Backlog" ? waiting.filter((t) => t.draft?.kind !== "drafting") : col.station === "Planned" ? waiting.filter((t) => t.draft?.kind === "drafting") : [];
    // The board shows the top of a long backlog; the Backlog tab holds the rest, grouped and filtered.
    const top = col.station === "Backlog" ? topOfBacklog(shown, BOARD_BACKLOG_SHOWN) : shown;
    cells.push(<Column key={col.station} col={col} waiting={top} waitingTotal={shown.length} onTake={take} onFinish={onFinish} lineStopped={lineRunning === false} jobs={jobs} />);
    const halted = view.andon[col.station] ?? [];
    andonCells.push(<div key={`andon-${col.station}`} class="andon__cell">{halted.map((c) => <AndonCard key={c.unitId} card={c} allowed={allowed} paused={paused} />)}</div>);
    if (col.station === GATE_AFTER && !only) {
      cells.push(<Gate key="gate" gate={view.gate} />);
      andonCells.push(<div key="andon-gate" class="andon__cell" />);
    }
  }
  const releasing = view.columns.find((c) => c.station === "Releasing");
  const before = BOARD_STATIONS.indexOf(GATE_AFTER) + 1;
  // The gate is a fixed narrow track between the stations before and after it.
  const tracks = only
    ? { gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }
    : { gridTemplateColumns: `repeat(${before}, minmax(0, 1fr)) 76px repeat(${BOARD_STATIONS.length - before}, minmax(0, 1fr))` };
  // One station beside the Backlog tab's list: the stops and approvals belong to the board and Needs a person, not there.
  if (only && only.length === 1) return <div class="board-wrap"><div class="board" style={tracks}>{cells}</div></div>;
  return (
    <div class="board-wrap">
      <div class="board" style={tracks}>{cells}</div>
      {releasing && view.releasedToday > 0 && <p class="released-note">{`${view.releasedToday} released in the last 24 hours, listed in Signed history.`}</p>}
      {view.approvals.length > 0 && (
        <div class="approvals" role="region" aria-label="Awaiting approval">
          <span class="approvals__tag">{`Awaiting approval (${view.approvals.length})`}</span>
          <p class="approvals__lead">Every check passed. Each waits for a person in the role named to review and sign; once signed it is certified.</p>
          <div class="approvals__cards">{view.approvals.map((c) => <ApprovalCard key={c.unitId} card={c} />)}</div>
        </div>
      )}
      <div class="andon" role="region" aria-label="Needs a person" aria-live="assertive" aria-relevant="additions">
        <span class="andon__tag">Needs a person</span>
        <div class="board board--andon" style={tracks}>{andonCells}</div>
      </div>
    </div>
  );
}
