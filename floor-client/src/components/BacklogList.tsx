// The Backlog tab's list: the tracker's waiting tickets as
// dense rows, grouped by epic, sprint or type, narrowed by search and quick
// views, each saying whether it is ready to send; tickets are selected and sent
// together, an epic's or sprint's ready ones at once. The view lives in the URL.

import type { JSX } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";

import { fetchTicket, type AvailableTicket, type FleetJobs } from "../api.ts";
import { ticketSections } from "../ticket-detail.ts";
import { Link } from "./Link.tsx";
import { epicHref, StoryBody, ticketHref } from "./StoryBody.tsx";
import {
  backlogGroups, DEFAULT_QUERY, groupsOffered, openingGroup, queryFrom, querySearch, quickCounts, readiness, READINESS_WORDS, workChip, workLabel, sendsInBulk, startsNowText, QUICK_VIEWS,
  type BacklogGroup, type BacklogGroupView, type BacklogQuery, type BacklogSort,
} from "../backlog.ts";
import { summaryOf, TICKET_DRAG_TYPE } from "./Board.tsx";
import { Icon } from "./Icon.tsx";

const groupWords = (): Readonly<Record<BacklogGroup, string>> => ({ work: workLabel(), epic: "Epic", sprint: "Sprint", type: "Type", none: "None" });
const SORT_WORDS: Readonly<Record<BacklogSort, string>> = { priority: "Priority", updated: "Recently updated", key: "Key" };

/** Where a send of several stands: how far it got, then what happened to each. */
export type BulkSend = { readonly kind: "sending"; readonly done: number; readonly of: number } | { readonly kind: "done"; readonly text: string; readonly ok: boolean };

export function TypeMark({ ticket }: { ticket: AvailableTicket }): JSX.Element {
  const kind = ticket.type?.kind ?? "task";
  const name = ticket.type?.name ?? "Ticket";
  return <span class={`tmark tmark--${kind}`} title={name} aria-label={name} role="img" />;
}

function ReadinessMark({ ticket, onFinish }: { ticket: AvailableTicket; onFinish?: ((t: AvailableTicket) => void) | undefined }): JSX.Element {
  const r = readiness(ticket);
  if (r === "finish" && onFinish) return <button type="button" class="rd rd--finish" onClick={() => onFinish(ticket)} title={ticket.draft?.kind === "failed" ? ticket.draft.detail : undefined}>{READINESS_WORDS.finish}</button>;
  const why = r === "blocked" ? `Blocked by ${(ticket.blocked_by ?? []).join(", ")}` : r === "ready" ? `States ${ticket.stated_criteria} acceptance criteria` : undefined;
  return <span class={`rd rd--${r}`} {...(why ? { title: why } : {})}>{r === "blocked" ? `Blocked by ${(ticket.blocked_by ?? [])[0]}${(ticket.blocked_by ?? []).length > 1 ? ` +${(ticket.blocked_by ?? []).length - 1}` : ""}` : READINESS_WORDS[r]}</span>;
}

/** Ready, drafted on send, and held, as one bar: how much of a group can go now. */
function MixBar({ mix }: { mix: BacklogGroupView["mix"] }): JSX.Element {
  const total = mix.ready + mix.drafted + mix.held || 1;
  const words = `${mix.ready} ready, ${mix.drafted} get criteria drafted on send, ${mix.held} held`;
  return (
    <span class="mix" role="img" aria-label={words} title={words}>
      {mix.ready > 0 && <span class="mix__seg mix__seg--ready" style={`flex-grow:${mix.ready / total}`} />}
      {mix.drafted > 0 && <span class="mix__seg mix__seg--drafted" style={`flex-grow:${mix.drafted / total}`} />}
      {mix.held > 0 && <span class="mix__seg mix__seg--held" style={`flex-grow:${mix.held / total}`} />}
    </span>
  );
}

/** A ticket opened in the list: its whole description, read from the floor, as the story, its assumptions and its criteria. */
function Detail({ ticket }: { ticket: AvailableTicket }): JSX.Element {
  const [whole, setWhole] = useState<AvailableTicket | { readonly failed: string } | null>(null);
  useEffect(() => void fetchTicket(ticket.key).then((r) => setWhole(r.ok ? r.body : { failed: r.detail })), [ticket.key]);
  // The list's own copy shows at once; the whole text replaces it when it arrives.
  const shown = whole && !("failed" in whole) ? whole : ticket;
  const s = ticketSections(shown.description);
  return (
    <li class="brow-detail" id={`ticket-${ticket.key}`}>
      <StoryBody s={s} />
      {s.story.length === 0 && s.criteria.length === 0 && <p class="muted">{whole === null ? "Reading the ticket…" : "This ticket has no description."}</p>}
      {whole && "failed" in whole && <p class="connection__status--bad">{`The whole ticket could not be read: ${whole.failed}.`}</p>}
      <p class="brow-detail__links"><Link href={ticketHref(ticket.key)}>Open the story</Link>{ticket.url && <a href={ticket.url} target="_blank" rel="noreferrer">Open it in the tracker</a>}</p>
    </li>
  );
}

function Row({ ticket, group, selected, onToggle, onSend, onFinish, epicLinks }: { ticket: AvailableTicket; group: BacklogGroup; selected: boolean; epicLinks: boolean; onToggle?: ((key: string) => void) | undefined; onSend?: ((key: string) => void) | undefined; onFinish?: ((t: AvailableTicket) => void) | undefined }): JSX.Element {
  const r = readiness(ticket);
  const sendable = onSend !== undefined && r !== "queued" && r !== "finish" && r !== "review";
  const summary = summaryOf(ticket.description);
  const [open, setOpen] = useState(false);
  return (
    <>
    <li
      class={`brow${selected ? " brow--selected" : ""}`}
      draggable={sendable}
      onDragStart={sendable ? (e) => { e.dataTransfer?.setData(TICKET_DRAG_TYPE, ticket.key); e.dataTransfer?.setData("text/plain", ticket.key); } : undefined}
    >
      {onToggle ? <input type="checkbox" class="brow__check" checked={selected} disabled={!sendable} onChange={() => onToggle(ticket.key)} aria-label={`Select ${ticket.key}`} /> : <span />}
      <TypeMark ticket={ticket} />
      <Link class="ticket-key ticket-key--link brow__key" href={ticketHref(ticket.key)} title={`Open ${ticket.key}`}>{ticket.key}</Link>
      <span class="brow__text">
        <button type="button" class="brow__title" aria-expanded={open} aria-controls={`ticket-${ticket.key}`} title={open ? "Close its details" : "Show its details here"} onClick={() => setOpen(!open)}><span class={`brow__caret${open ? " brow__caret--open" : ""}`} aria-hidden="true" />{ticket.title}</button>
        {summary && <span class="brow__summary">{summary}</span>}
      </span>
      <span class="brow__meta">
        {ticket.priority !== null && <span class="chip" title="Priority in the tracker; lower is more urgent">{`P${ticket.priority}`}</span>}
        {group === "work" && workChip(ticket) && <span class="chip">{workChip(ticket)}</span>}
        {group !== "epic" && epicLinks && ticket.epic && <Link class="chip brow__epic" href={epicHref(ticket.epic.key)} title={`Open the epic ${ticket.epic.title}`}>{ticket.epic.title}</Link>}
        {group !== "sprint" && ticket.sprint && ticket.sprint.state !== "closed" && <span class={`chip${ticket.sprint.state === "active" ? " chip--now" : ""}`}>{ticket.sprint.name}</span>}
        {ticket.labels.slice(0, 2).map((l) => <span key={l} class="chip chip--label">{l}</span>)}
      </span>
      <ReadinessMark ticket={ticket} onFinish={onFinish} />
      {sendable ? <button type="button" class="brow__send" onClick={() => onSend(ticket.key)} title={`Send ${ticket.key} to the factory`}>Send<Icon name="arrow" size={12} /></button> : r === "review" ? <Link class="brow__send" href="/" title={`${ticket.key} is sent when its plan is approved`}>Review the plan</Link> : <span />}
    </li>
    {open && <Detail ticket={ticket} />}
    </>
  );
}

function Group({ g, group, open, onOpen, selected, onToggle, onSelectGroup, onSend, onFinish, epicLinks }: {
  g: BacklogGroupView; group: BacklogGroup; open: boolean; onOpen: () => void; selected: ReadonlySet<string>; epicLinks: boolean;
  onToggle?: ((key: string) => void) | undefined; onSelectGroup?: ((keys: readonly string[]) => void) | undefined; onSend?: ((key: string) => void) | undefined; onFinish?: ((t: AvailableTicket) => void) | undefined;
}): JSX.Element {
  const bulk = g.tickets.filter(sendsInBulk).map((t) => t.key);
  const unpicked = bulk.filter((k) => !selected.has(k));
  return (
    <section class="bgroup" aria-label={g.title}>
      <div class="bgroup__head">
        <button type="button" class="bgroup__toggle" aria-expanded={open} onClick={onOpen}>
          <span class={`bgroup__caret${open ? " bgroup__caret--open" : ""}`} aria-hidden="true" />
          <span class="bgroup__title">{g.title}</span>
        </button>
        {g.key && group === "epic" ? (epicLinks && <Link class="bgroup__open" href={epicHref(g.key)} title={`Open the epic ${g.title}`}>Open the epic</Link>)
          : g.key && (g.url ? <a class="ticket-key ticket-key--link" href={g.url} target="_blank" rel="noreferrer">{g.key}</a> : <span class="ticket-key">{g.key}</span>)}
        {g.note && <span class={`chip${g.note === "Active" ? " chip--now" : ""}`}>{g.note}</span>}
        <span class="column__count">{g.tickets.length}</span>
        {group !== "none" && <MixBar mix={g.mix} />}
        {onSelectGroup && unpicked.length > 0 && <button type="button" class="bgroup__pick" onClick={() => onSelectGroup(unpicked)}>{`Select ${unpicked.length} to send`}</button>}
      </div>
      {open && <ul class="brows">{g.tickets.map((t) => <Row key={t.key} ticket={t} group={group} selected={selected.has(t.key)} onToggle={onToggle} onSend={onSend} onFinish={onFinish} epicLinks={epicLinks} />)}</ul>}
    </section>
  );
}

/**
 * The backlog as a list. `onSend` sends one ticket and `onSendMany` several,
 * both through the floor's intake action; absent, the viewer only reads.
 */
export function BacklogList({ tickets, onSend, onSendMany, onFinish, jobs, sending = null, ageMs, epicLinks = true }: {
  tickets: readonly AvailableTicket[];
  /** Off on an epic's own page, where every ticket is of that epic. */
  epicLinks?: boolean;
  onSend?: ((key: string) => void) | undefined;
  onSendMany?: ((keys: readonly string[]) => Promise<void>) | undefined;
  onFinish?: ((t: AvailableTicket) => void) | undefined;
  jobs?: FleetJobs | undefined;
  sending?: BulkSend | null;
  /** How old the tracker's answer is, when it was kept rather than fresh. */
  ageMs?: number | undefined;
}): JSX.Element {
  const [query, setQuery] = useState<BacklogQuery>(() => queryFrom(typeof window === "undefined" ? "" : window.location.search));
  // A URL that names a grouping keeps it; otherwise a staged backlog opens by its work.
  const [named, setNamed] = useState(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).has("group"));
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // The view is in the URL, so it can be bookmarked or shared; replaced, not pushed, so Back leaves the tab.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const search = querySearch(query);
    // Chosen over the opening grouping, the default grouping is named in the URL too, so a reload keeps it.
    const kept = named && query.group === DEFAULT_QUERY.group ? `${search ? `${search}&` : "?"}group=${query.group}` : search;
    const next = `${window.location.pathname}${kept}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(window.history.state, "", next);
  }, [query, named]);
  const offered = useMemo(() => groupsOffered(tickets), [tickets]);
  const wanted = named || query.group !== DEFAULT_QUERY.group ? query.group : openingGroup(offered);
  const group = offered.includes(wanted) ? wanted : "none";
  const groups = useMemo(() => backlogGroups(tickets, { ...query, group }), [tickets, query, group]);
  const counts = useMemo(() => quickCounts(tickets, query.q), [tickets, query.q]);
  // A ticket that left the backlog (taken, or done in the tracker) leaves the selection too.
  const present = new Set(tickets.map((t) => t.key));
  const picked = [...selected].filter((k) => present.has(k));
  const toggle = (key: string): void => setSelected((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const canSelect = onSendMany !== undefined;
  const busy = sending?.kind === "sending";
  const send = async (): Promise<void> => {
    if (!onSendMany || picked.length === 0) return;
    await onSendMany(picked);
    setSelected(new Set());
  };
  const shown = groups.reduce((n, g) => n + g.tickets.length, 0);
  const startsNow = startsNowText(picked.length, jobs?.free);
  return (
    <div class="blist">
      <div class="blist__bar">
        <label class="blist__search">
          <span class="visually-hidden">Search the backlog</span>
          <input type="search" placeholder="Search key, title, epic, sprint or label" value={query.q} onInput={(e) => setQuery({ ...query, q: (e.target as HTMLInputElement).value })} />
        </label>
        <div class="seg" role="group" aria-label="Group by">
          <span class="seg__label">Group</span>
          {offered.map((g) => <button key={g} type="button" aria-pressed={group === g} onClick={() => { setNamed(true); setQuery({ ...query, group: g }); }}>{groupWords()[g]}</button>)}
        </div>
        <label class="blist__sort">
          <span class="seg__label">Sort</span>
          <select value={query.sort} onChange={(e) => setQuery({ ...query, sort: (e.target as HTMLSelectElement).value as BacklogSort })}>
            {(Object.keys(SORT_WORDS) as BacklogSort[]).map((s) => <option key={s} value={s}>{SORT_WORDS[s]}</option>)}
          </select>
        </label>
      </div>
      <div class="quick" role="group" aria-label="Quick views">
        {QUICK_VIEWS.map((v) => (
          <button key={v.id} type="button" class="quick__view" aria-pressed={query.quick === v.id} disabled={counts[v.id] === 0 && query.quick !== v.id} onClick={() => setQuery({ ...query, quick: v.id })}>
            {v.label}<span class="quick__count">{counts[v.id]}</span>
          </button>
        ))}
        {ageMs !== undefined && ageMs >= 60_000 && <span class="blist__age">{`From the tracker ${Math.round(ageMs / 60_000)} min ago, updating`}</span>}
      </div>
      {shown === 0 ? (
        <p class="blist__empty">{tickets.length === 0 ? "Nothing is waiting in the tracker's backlog states." : "No waiting ticket matches this view. Clear the search or choose All."}</p>
      ) : (
        groups.map((g) => (
          <Group
            key={g.id} g={g} group={group} open={!closed.has(g.id)}
            onOpen={() => setClosed((c) => { const n = new Set(c); if (n.has(g.id)) n.delete(g.id); else n.add(g.id); return n; })}
            selected={selected} onToggle={canSelect && !busy ? toggle : undefined}
            onSelectGroup={canSelect && !busy ? (keys) => setSelected((s) => new Set([...s, ...keys])) : undefined}
            onSend={busy ? undefined : onSend} onFinish={onFinish} epicLinks={epicLinks}
          />
        ))
      )}
      {(picked.length > 0 || sending) && (
        <div class="sendbar" role="region" aria-label="Send selected tickets">
          {sending?.kind === "sending" ? (
            <span class="sendbar__text" role="status">{`Sending ${sending.done + 1} of ${sending.of} to the factory`}</span>
          ) : picked.length > 0 ? (
            <>
              <span class="sendbar__text"><strong>{`${picked.length} selected`}</strong>{startsNow && <span class="sendbar__hint">{startsNow}</span>}</span>
              <button type="button" class="btn btn--quiet btn--small" onClick={() => setSelected(new Set())}>Clear</button>
              <button type="button" class="btn btn--primary btn--small" onClick={() => void send()}>{`Send ${picked.length} to factory`}</button>
            </>
          ) : sending?.kind === "done" ? (
            <span class={`sendbar__text${sending.ok ? "" : " sendbar__text--warn"}`} role="status">{sending.text}</span>
          ) : null}
        </div>
      )}
    </div>
  );
}
