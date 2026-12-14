// A waiting story and an epic, each on a page of its own:
// on a built-in kanban the Backlog's stories had no tracker page, and an
// opened finding read as one paragraph. The story is read whole from the
// floor; the epic gathers its waiting stories as the Backlog lists them.
// Sending goes through the same intake as the Backlog, refused on the server
// to a role that may not.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";

import { fetchBacklog, fetchTicket, type AvailableTicket, type BacklogResult, type FleetJobs } from "../api.ts";
import { readiness, READINESS_WORDS } from "../backlog.ts";
import { bulkSentText, sendTickets, type SentOutcome } from "../send-tickets.ts";
import { ticketSections } from "../ticket-detail.ts";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { BacklogList, TypeMark, type BulkSend } from "./BacklogList.tsx";
import { Icon } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { epicHref, StoryBody } from "./StoryBody.tsx";

type Loaded<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "missing" } | { readonly kind: "failed"; readonly detail: string };

/** What one story's send did, in words, and where to follow it. */
function sentWords(key: string, o: SentOutcome & { readonly failures: Readonly<Record<string, string>> }): { readonly text: string; readonly ok: boolean } {
  if (o.started.length > 0) return { text: `Sent. ${key} is on the line.`, ok: true };
  if (o.drafting.length > 0) return { text: "Sent. Its acceptance criteria are being drafted; it starts once they carry every one it states.", ok: true };
  if (o.person.length > 0) return { text: `${o.failures[key] ?? "Its criteria must be written by a person"}. Write them from the Backlog, where it is sent with them.`, ok: false };
  return { text: `${key} could not be sent: ${o.failures[key] ?? "try again"}.`, ok: false };
}

function OnTheLine({ unitKey, units }: { unitKey: string; units: FactoryState["units"] }): JSX.Element | null {
  const unit = units[unitKey];
  if (!unit) return null;
  return <p class="story__line"><Link href={`/units/${encodeURIComponent(unitKey)}`}>{`On the line: ${unit.state.replace(/_/g, " ")}`}</Link></p>;
}

export function TicketPage({ ticketKey, units, maySend, codeView }: { ticketKey: string; units: FactoryState["units"]; /** Not paused, and the person's roles send backlog tickets (checked again on the server). */ maySend: boolean; codeView: boolean }): JSX.Element {
  const [ticket, setTicket] = useState<Loaded<AvailableTicket> | null>(null);
  const [said, setSaid] = useState<{ readonly text: string; readonly ok: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTicket(null);
    setSaid(null);
    let live = true;
    void fetchTicket(ticketKey).then((r) => live && setTicket(r.ok ? { kind: "ok", value: r.body } : r.failure_mode === "floor.not_found" ? { kind: "missing" } : { kind: "failed", detail: r.detail }));
    return () => { live = false; };
  }, [ticketKey]);
  const back = <p class="story__crumbs"><Link href="/floor/backlog">Backlog</Link></p>;
  if (ticket === null) return <section class="story" aria-busy="true">{back}<div class="board-skeleton" role="status" aria-label={`Loading ${ticketKey}`} /></section>;
  if (ticket.kind !== "ok") {
    return (
      <section class="story">
        {back}
        <h1 class="story__title">{ticketKey}</h1>
        {ticket.kind === "failed" ? <p class="notice notice--stop" role="alert">{`${ticketKey} could not be read: ${ticket.detail}.`}</p>
          : units[ticketKey] ? <p class="notice">{`${ticketKey} has left the backlog: the factory has it.`}</p>
          : <p class="notice">{`${ticketKey} is not waiting in the backlog: it may be done, or not in a backlog state in the tracker.`}</p>}
        <OnTheLine unitKey={ticketKey} units={units} />
      </section>
    );
  }
  const t = ticket.value;
  const r = readiness(t);
  const sendable = maySend && r !== "queued" && r !== "finish" && r !== "review" && t.draft?.kind !== "drafting" && !units[t.key];
  const send = async (): Promise<void> => {
    setBusy(true);
    const o = await sendTickets([t.key]);
    setBusy(false);
    setSaid(sentWords(t.key, o));
  };
  return (
    <article class="story" aria-labelledby="story-title">
      <p class="story__crumbs">
        <Link href="/floor/backlog">Backlog</Link>
        {t.epic && <><span aria-hidden="true">/</span><Link href={epicHref(t.epic.key)}>{t.epic.title}</Link></>}
      </p>
      <header class="story__head">
        <div class="story__keyline">
          <TypeMark ticket={t} />
          <span class="ticket-key">{t.key}</span>
          <span class="chip chip--state">{t.state}</span>
          {t.priority !== null && <span class="chip" title="Priority in the tracker; lower is more urgent">{`P${t.priority}`}</span>}
          {t.sprint && t.sprint.state !== "closed" && <span class={`chip${t.sprint.state === "active" ? " chip--now" : ""}`}>{t.sprint.name}</span>}
          {t.labels.map((l) => <span key={l} class="chip chip--label">{l}</span>)}
        </div>
        <h1 id="story-title" class="story__title">{t.title}</h1>
      </header>
      <div class="story__layout">
        <div class="story__body">
          <StoryBody s={ticketSections(t.description)} codeView={codeView} heading="h2" />
          {!t.description?.trim() && <p class="muted">This ticket has no description.</p>}
        </div>
        <aside class="story__side" aria-label="Sending it">
          <p class={`rd rd--${r}`}>{r === "blocked" ? `Blocked by ${(t.blocked_by ?? []).join(", ")}` : READINESS_WORDS[r]}</p>
          {r === "review" && <p class="muted">It is sent with its plan when the plan is approved. <Link href="/">Review the plan</Link></p>}
          {r === "finish" && t.draft?.kind === "failed" && <p class="muted">{`Its drafted criteria fell short: ${t.draft.detail}. Finish them from the Backlog.`}</p>}
          {sendable && <button type="button" class="btn btn--primary btn--small" disabled={busy} onClick={() => void send()}>{busy ? "Sending…" : <>Send to factory<Icon name="arrow" size={12} /></>}</button>}
          {said && <p class={said.ok ? "notice" : "notice notice--wait"} role="status">{said.text}</p>}
          <OnTheLine unitKey={t.key} units={units} />
          {t.url && /^https?:\/\//.test(t.url) && <a href={t.url} target="_blank" rel="noreferrer">Open it in the tracker<Icon name="external" size={11} /></a>}
        </aside>
      </div>
    </article>
  );
}

export function EpicPage({ epicKey, maySend, codeView, jobs }: { epicKey: string; maySend: boolean; codeView: boolean; jobs?: FleetJobs | undefined }): JSX.Element {
  const [backlog, setBacklog] = useState<BacklogResult | null>(null);
  const [sending, setSending] = useState<BulkSend | null>(null);
  useEffect(() => {
    let live = true;
    void fetchBacklog().then((b) => live && setBacklog(b));
    return () => { live = false; };
  }, [epicKey]);
  const back = <p class="story__crumbs"><Link href="/floor/backlog">Backlog</Link></p>;
  if (backlog === null) return <section class="story" aria-busy="true">{back}<div class="board-skeleton" role="status" aria-label="Loading the epic" /></section>;
  if (backlog.kind !== "ok") return <section class="story">{back}<p class="notice notice--stop" role="alert">{`The backlog could not be read: ${backlog.detail}.`}</p></section>;
  const self = backlog.tickets.find((t) => t.key === epicKey);
  const stories = backlog.tickets.filter((t) => t.key !== epicKey && t.epic?.key === epicKey && t.draft?.kind !== "drafting");
  const named = stories.find((t) => t.epic)?.epic;
  const title = self?.title ?? named?.title ?? epicKey;
  const url = self?.url ?? named?.url ?? null;
  const counts = stories.reduce<Record<string, number>>((n, t) => ({ ...n, [readiness(t)]: (n[readiness(t)] ?? 0) + 1 }), {});
  const sendMany = async (keys: readonly string[]): Promise<void> => {
    const outcome = await sendTickets(keys, (done) => setSending({ kind: "sending", done, of: keys.length }));
    setSending({ kind: "done", ok: outcome.failed.length === 0 && outcome.person.length === 0, text: bulkSentText(outcome) });
    setBacklog(await fetchBacklog());
  };
  return (
    <article class="story story--epic" aria-labelledby="epic-title">
      {back}
      <header class="story__head">
        <div class="story__keyline">
          <span class="tmark tmark--epic" role="img" aria-label="Epic" />
          <span class="ticket-key">{epicKey}</span>
          {url && /^https?:\/\//.test(url) && <a href={url} target="_blank" rel="noreferrer">Open it in the tracker<Icon name="external" size={11} /></a>}
        </div>
        <h1 id="epic-title" class="story__title">{title}</h1>
        <p class="story__counts">{stories.length === 0 ? "No story of this epic is waiting in the backlog." : `${stories.length} waiting. ${(Object.keys(READINESS_WORDS) as (keyof typeof READINESS_WORDS)[]).filter((k) => counts[k]).map((k) => `${READINESS_WORDS[k]}: ${counts[k]}`).join("; ")}.`}</p>
      </header>
      {self?.description?.trim() && <div class="story__body story__body--epic"><StoryBody s={ticketSections(self.description)} codeView={codeView} heading="h2" /></div>}
      {stories.length > 0 && (
        <BacklogList
          tickets={stories} jobs={jobs} sending={sending} epicLinks={false}
          onSend={maySend ? (key) => void sendMany([key]) : undefined}
          onSendMany={maySend ? sendMany : undefined}
        />
      )}
    </article>
  );
}

