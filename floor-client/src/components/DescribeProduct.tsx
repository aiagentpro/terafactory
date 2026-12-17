// A new product described on the floor (FR-GREEN-02, J15, ADR-109):
// with nothing on the line yet, a person says what software to build and the
// project's agent plans it into the backlog. A description that asks for no
// software is read back with the product that would serve it, to edit or to
// plan as written; a plan's stories wait in the backlog, grouped in epics,
// until the Product Owner approves it, which sends the walking skeleton, or
// discards it, which takes its stories out of the backlog.

import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { describeProduct, discardPlan, fetchProductIdea, fetchProductPlan, postAction, redescribeIdea, type PlanItem, type ProductPlanStatus } from "../api.ts";
import { bulkSentText, sendTickets } from "../send-tickets.ts";
import { Link } from "./Link.tsx";
import { openAsk } from "./Ask.tsx";

// While a plan is being made, how often the board asks whether it is done: a plan takes a few minutes.
const PLAN_POLL_MS = 15_000;

type Said = { readonly tone: "ok" | "bad" | "wait"; readonly text: string } | null;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What terafactory does and does not, said quietly in every step before a plan is reviewed, so a newcomer knows what a description becomes (ADR-109). */
export function WhatItDoes(): JSX.Element {
  return <p class="muted describe__about">Terafactory builds software: it plans your description into stories for you to approve, builds each with your organization's coding agent, and certifies every change before it reaches your repository. It does not research or answer questions, such as who to sell to; it reads them back as software that would help, for you to edit.</p>;
}

/** The description box, with what fits it said up front (ADR-109). */
function DescribeForm({ initial, planned, agentStep, onPlanned }: { initial: string; planned: string | null; agentStep: string | null; onPlanned: (unit: string, words: string) => void }): JSX.Element {
  const [text, setText] = useState(initial);
  useEffect(() => setText((now) => (now.trim() === "" ? initial : now)), [initial]);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const send = async (): Promise<void> => {
    setBusy(true);
    const r = await describeProduct(text);
    // Sent, the button stays disabled: one plan is written at a time.
    if (!r.ok) { setBusy(false); return setSaid({ tone: "bad", text: r.detail }); }
    onPlanned(r.body.unit, text);
  };
  return (
    <section class="panel connection describe" aria-labelledby="describe-title">
      <header class="connection__head"><h2 id="describe-title">Describe what to build</h2></header>
      <p>Say what the software is for, who uses it and what it must do. The project's agent plans it into stories with acceptance criteria, grouped in epics, for you to review and approve; then each one is built and certified.</p>
      <WhatItDoes />
      <p><button type="button" class="link-button describe__ask" onClick={openAsk}>Talk it through with the agent instead</button><span class="muted">, or attach a requirements document there.</span></p>
      {planned && <p class="notice notice--wait" role="status">{`Your idea from when the project was started is queued as ${planned}. ${agentStep ? `No agent is chosen yet, so it waits: ${agentStep}.` : "The line plans it on its next pass."}`}</p>}
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label for="describe-text">The software</label>
        <textarea id="describe-text" class="text-input" rows={7} value={text} placeholder="A web app where our branch staff look up a customer's cards, freeze a lost card and order a replacement. Staff sign in with the company's SSO; every change is logged for audit." onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={busy || text.trim().length < 40}>{busy ? "Sending…" : "Plan it"}</button></span>
      </form>
      {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
    </section>
  );
}

/** A description the plan read as no product: why, the product that would serve it, and planning it as written (ADR-109). */
function Triaged({ plan, onPlanned }: { plan: Extract<ProductPlanStatus, { kind: "triaged" }>; onPlanned: (unit: string, words: string) => void }): JSX.Element {
  const research = plan.reading === "research";
  // The agent's draft, its recommendation or its assumed answers, is what the box holds; planning it confirms it.
  const drafted = Boolean(plan.suggested_description);
  const [text, setText] = useState(plan.suggested_description ?? plan.description ?? "");
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  // The same words would be read the same way: Plan it waits for the answers, and the link plans them as they are.
  const unchanged = text.trim() === (plan.description ?? "").trim();
  const send = async (words: string, confirmed: boolean): Promise<void> => {
    setBusy(true);
    const r = await describeProduct(words, confirmed);
    setBusy(false);
    if (!r.ok) return setSaid({ tone: "bad", text: r.detail });
    onPlanned(r.body.unit, words);
  };
  return (
    <section class="panel connection describe" aria-labelledby="triage-title">
      <header class="connection__head"><h2 id="triage-title">{research ? "This reads as a question, not software to build" : "The plan needs a few answers first"}</h2></header>
      {plan.description && <figure class="describe__words"><figcaption class="muted">What you asked</figcaption><blockquote>{plan.description}</blockquote></figure>}
      <p><strong>How the agent read it:</strong> {plan.reason}</p>
      {plan.assumptions && plan.assumptions.length > 0
        ? <ol class="describe__questions">{plan.assumptions.map((a) => <li key={a.question}>{a.question}<br /><span class="muted">Assumed: </span>{a.answer}</li>)}</ol>
        : plan.questions && plan.questions.length > 0 && <ol class="describe__questions">{plan.questions.map((q) => <li key={q}>{q}</li>)}</ol>}
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void send(text, drafted); }}>
        <label for="triage-text">{research ? (drafted ? "What Terafactory recommends building, for you to edit" : "Describe the software to build instead") : drafted ? "Terafactory's draft, with those answers assumed: correct anything wrong, then plan it" : "Your description, with the answers added"}</label>
        <textarea id="triage-text" class="text-input" rows={7} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <span class="connection__actions">
          <button type="submit" class="action__button action__button--primary" disabled={busy || unchanged || text.trim().length < 40}>{busy ? "Sending…" : "Plan it"}</button>
          {plan.description && <button type="button" class="link-button" disabled={busy} onClick={() => void send(plan.description!, true)}>Plan my words as they are</button>}
        </span>
        {unchanged && !busy && <p class="muted">{research ? "Write the software to build in the box above, then Plan it." : "Add your answers to the description above, then Plan it."}</p>}
      </form>
      {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
      <WhatItDoes />
    </section>
  );
}

/** A plan whose stories wait in the backlog: approving it sends the walking skeleton (ADR-109). */
/** What approving the plan commits to: each epic with its stories by title, the first story marked as the one that starts (ADR-109). */
function PlanStories({ plan }: { plan: Extract<ProductPlanStatus, { kind: "proposed" }> }): JSX.Element | null {
  const items = plan.items ?? [];
  if (items.length === 0) return plan.epics.length > 0 ? <ul class="describe__epics">{plan.epics.map((e) => <li key={e.title}><span>{e.title}</span><span class="muted">{plural(e.stories, "story", "stories")}</span></li>)}</ul> : null;
  const groups = [...new Set(items.map((i) => i.epic ?? ""))];
  return (
    <div class="describe__plan">
      {groups.map((epic) => {
        const stories = items.filter((i) => (i.epic ?? "") === epic);
        return (
          <section key={epic || "stories"} class="describe__epic" aria-label={epic || "Stories"}>
            <h3>{epic || "Stories"}<span class="muted">{` · ${plural(stories.length, "story", "stories")}`}</span></h3>
            <ol>{stories.map((i) => {
              const line = <><span class="mono muted">{i.key}</span><span>{i.title}{(plan.revisions ?? []).filter((r) => r.key === i.key).map((r) => <span key={r.revises} class="describe__revises">{`Changes ${r.revises}: ${r.why}`}</span>)}</span>{i.key === plan.skeleton ? <span class="chip">starts first</span> : i.after && i.after.length > 0 ? <span class="muted describe__after">{`after ${i.after.join(", ")}`}</span> : <span />}</>;
              return <li key={i.key}>{hasDetail(i) ? <details class="describe__story"><summary class="describe__line">{line}</summary><StoryBody item={i} /></details> : <div class="describe__line">{line}</div>}</li>;
            })}</ol>
          </section>
        );
      })}
    </div>
  );
}

// How a criterion is proven, in a person's words; any other check is named as it is.
const PROOF: Readonly<Record<string, string>> = { "holdout.acceptance": "a hidden acceptance test", "holdout.rule": "a hidden rule check" };
const proofOf = (check: string): string => PROOF[check] ?? (check.startsWith("command.") ? `the ${check.slice("command.".length).replace(/_/g, " ")} check` : check);

const hasDetail = (i: PlanItem): boolean => Boolean(i.about || (i.criteria && i.criteria.length > 0) || (i.assumptions && i.assumptions.length > 0));

/** A story opened in the review: what it does, what it waits for, what was assumed, and the criteria that prove it. */
function StoryBody({ item }: { item: PlanItem }): JSX.Element {
  return (
    <div class="describe__story-body">
      {(item.about ?? "").split("\n\n").filter(Boolean).map((p) => <p key={p}>{p}</p>)}
      {item.after && item.after.length > 0 && <p class="muted">{`Starts after ${item.after.join(", ")}.`}</p>}
      {item.assumptions && item.assumptions.length > 0 && <ul class="describe__assumed">{item.assumptions.map((a) => <li key={a}><span class="muted">Assumed: </span>{a}</li>)}</ul>}
      {item.criteria && item.criteria.length > 0 && (
        <>
          <h4>Acceptance criteria</h4>
          <ol class="describe__criteria">{item.criteria.map((c) => <li key={c.ac_id}>{`${c.given ? `Given ${c.given}, when` : "When"} ${c.when}, then ${c.then}.`}<span class="muted">{` Proved by ${proofOf(c.check)}.`}</span></li>)}</ol>
        </>
      )}
    </div>
  );
}

/** Every assumption the agent made, by story, for the person to check before approving. */
function PlanAssumptions({ items }: { items: readonly PlanItem[] }): JSX.Element | null {
  const all = items.flatMap((i) => (i.assumptions ?? []).map((a) => ({ key: i.key, text: a })));
  if (all.length === 0) return null;
  return (
    <section class="describe__assumptions" aria-labelledby="assumptions-title">
      <h3 id="assumptions-title">{`Assumptions to check · ${all.length}`}</h3>
      <p class="muted">The agent decided these where your description said nothing. To change one, edit its story in the backlog, or discard the plan and say it in your description.</p>
      <ul>{all.map((a) => <li key={`${a.key}:${a.text}`}><span class="mono muted">{a.key}</span><span>{a.text}</span></li>)}</ul>
    </section>
  );
}

/** Where a unit stands on the board, in a person's words. */
export type UnitOnBoard = { readonly station: string; readonly state: string };

// A story the line has finished: certified, or released after it.
const FINISHED = new Set(["certified", "released"]);
const finished = (u: UnitOnBoard | undefined): boolean => u !== undefined && FINISHED.has(u.state);

/** Where a plan's story stands, in a person's words, and whether it is moving, waiting, finished or held. */
export function storyStanding(i: PlanItem, units: Readonly<Record<string, UnitOnBoard>>, sentNow: ReadonlySet<string>): { readonly words: string; readonly tone: "done" | "now" | "wait" | "held" | "idle" } {
  const u = units[i.key];
  if (u?.state === "halted") return { words: "Needs a person", tone: "held" };
  if (finished(u)) return { words: "Certified", tone: "done" };
  if (u) return { words: u.station, tone: "now" };
  if (!i.sent && !sentNow.has(i.key)) return { words: "Not sent", tone: "idle" };
  const open = (i.after ?? []).filter((k) => !finished(units[k]));
  return open.length > 0 ? { words: `Waits for ${open.join(", ")}`, tone: "wait" } : { words: "Starts on the next pass", tone: "wait" };
}

/**
 * An approved plan until every story is done: how many are
 * certified, what is on the line now, each story's standing linked to it,
 * and the stories not sent yet, to send.
 */
function Approved({ skeleton, stories, unit, items, units, sentNow, canApprove, onSent }: { skeleton: string; stories: number | null; unit: UnitOnBoard | undefined; items: readonly PlanItem[] | undefined; units: Readonly<Record<string, UnitOnBoard>>; sentNow: ReadonlySet<string>; canApprove: boolean; onSent: (keys: readonly string[]) => void }): JSX.Element {
  const [said, setSaid] = useState<Said>(null);
  if (items && items.length > 0) {
    const standing = items.map((i) => ({ i, s: storyStanding(i, units, sentNow) }));
    const certified = standing.filter((x) => x.s.tone === "done").length;
    const now = standing.filter((x) => x.s.tone === "now").map((x) => `${x.i.key} in ${x.s.words}`);
    const held = standing.filter((x) => x.s.tone === "held").length;
    const unsent = standing.filter((x) => x.s.tone === "idle").map((x) => x.i.key);
    const sendRest = async (): Promise<void> => {
      setSaid({ tone: "wait", text: `Sending 1 of ${unsent.length}…` });
      const r = await sendTickets(unsent, (n) => setSaid({ tone: "wait", text: `Sending ${n + 1} of ${unsent.length}…` }));
      setSaid({ tone: r.failed.length + r.person.length > 0 ? "bad" : "ok", text: bulkSentText(r) });
      onSent([...r.started, ...r.drafting]);
    };
    return (
      <section class="panel connection describe" aria-labelledby="approved-title">
        <header class="connection__head"><h2 id="approved-title">Your plan is being built</h2></header>
        <p role="status">{[`${certified} of ${plural(items.length, "story", "stories")} certified`, now.length > 0 ? `now: ${now.join(", ")}` : null, held > 0 ? `${plural(held, "story needs", "stories need")} a person` : null].filter(Boolean).join(" · ")}</p>
        <ol class="describe__progress">{standing.map(({ i, s }) => (
          <li key={i.key}>
            {units[i.key] ? <Link class="mono" href={`/units/${encodeURIComponent(i.key)}`}>{i.key}</Link> : <span class="mono muted">{i.key}</span>}
            <span>{i.title}</span>
            <span class={`chip chip--${s.tone}`}>{s.words}</span>
          </li>
        ))}</ol>
        <span class="connection__actions">
          {canApprove && unsent.length > 0 && <button type="button" class="action__button action__button--primary" disabled={said?.tone === "wait"} onClick={() => void sendRest()}>{`Build the other ${plural(unsent.length, "story", "stories")}`}</button>}
          <Link class="action__button" href="/floor/backlog">Open the Backlog</Link>
        </span>
        {unsent.length > 0 && <p class="muted">{`Not sent yet: ${unsent.join(", ")}. Each starts once the stories it waits for are done.`}</p>}
        {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
      </section>
    );
  }
  const where = !unit ? "is starting on the line" : unit.state === "halted" ? "is waiting for you: open it to see what it needs" : `is in ${unit.station} now`;
  const rest = stories !== null && stories > 1 ? ` The other ${plural(stories - 1, "story", "stories")} wait in the Backlog: send each when you are ready.` : "";
  return (
    <section class="panel connection describe" aria-labelledby="approved-title" role="status">
      <header class="connection__head"><h2 id="approved-title">Plan approved</h2></header>
      <p>{`${skeleton}, the first story, ${where}.${rest}`}</p>
      <span class="connection__actions">
        <Link class="action__button action__button--primary" href={`/units/${encodeURIComponent(skeleton)}`}>{`Follow ${skeleton}`}</Link>
        <Link class="action__button" href="/floor/backlog">Open the Backlog</Link>
      </span>
    </section>
  );
}

/**
 * A plan queued and not yet taken: the words it will plan, why it has not
 * started, and, for the idea kept from the project's start, a chance to
 * change them while nothing has read them.
 */
function Queued({ unit, words, agentStep, canEdit, onEdited }: { unit: string; words: string | null; agentStep: string | null; canEdit: boolean; onEdited: (words: string, unit: string) => void }): JSX.Element {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(words ?? "");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  const save = async (): Promise<void> => {
    setBusy(true);
    const r = await redescribeIdea(text);
    setBusy(false);
    if (!r.ok) return setSaid({ tone: "bad", text: r.detail });
    setEditing(false);
    setSaid({ tone: "ok", text: `Saved: queued as ${r.body.unit} in place of the earlier words.` });
    onEdited(text.trim(), r.body.unit);
  };
  return (
    <section class="panel connection describe" aria-labelledby="queued-title">
      <header class="connection__head"><h2 id="queued-title">{agentStep ? "Your product's plan waits for an agent" : "Your product is queued to plan"}</h2></header>
      <p>{agentStep
        ? `Nothing has read it yet: planning starts once the project has an agent to plan it. To give it one, ${agentStep}.`
        : `Planning starts when a worker takes ${unit}: the agent reads the description, then writes stories with acceptance criteria, grouped in epics, for you to review.`}</p>
      {editing ? (
        <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <label for="queued-text">What to plan</label>
          <textarea id="queued-text" class="text-input" rows={6} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
          <span class="connection__actions">
            <button type="submit" class="action__button action__button--primary" disabled={busy || text.trim().length < 40}>{busy ? "Saving…" : "Plan these words instead"}</button>
            <button type="button" class="link-button" disabled={busy} onClick={() => { setEditing(false); setText(words ?? ""); }}>Keep the words as they are</button>
          </span>
        </form>
      ) : words !== null && (
        <figure class="describe__words">
          <figcaption class="muted">What it will plan</figcaption>
          <blockquote>{words}</blockquote>
          {canEdit && <button type="button" class="link-button" onClick={() => { setSaid(null); setEditing(true); }}>Change the description</button>}
        </figure>
      )}
      <WhatItDoes />
      {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
    </section>
  );
}

/** A plan being written: what the agent is doing, so the page never sits on the description box meanwhile. */
type Progress = NonNullable<Extract<ProductPlanStatus, { kind: "planning" }>["progress"]>;

// A plan's steps as the person waiting reads them, in order.
const PLAN_STEPS: readonly (readonly [Progress["step"] | "ready", string])[] = [
  ["waiting", "A worker takes the plan"],
  ["reading", "Reading your description"],
  ["writing", "Writing the stories and their acceptance criteria"],
  ["checking", "Checking the plan: every criterion has its check, and no story breaks another"],
  ["ready", "Your plan, ready to review"],
];
// Without earlier plans to go by, what a plan usually takes, said as a range.
const USUAL_TEXT = "plans usually take 2 to 6 minutes";
// Past this, a plan with no earlier ones to go by is said to be taking longer than usual.
const LONG_WITHOUT_USUAL_MS = 10 * 60_000;
// How often the time so far is said again while the plan is written.
const ELAPSED_TICK_MS = 15_000;

const minutes = (ms: number): string => { const m = Math.max(1, Math.round(ms / 60_000)); return `${m} min`; };

/** The plan's steps ticked as its events arrive, what the agent is doing now, and the time so far against the usual. */
function PlanningSteps({ since, progress, taken }: { since: string | null; progress: Progress | null; taken: boolean }): JSX.Element {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS); return () => clearInterval(t); }, []);
  const at = PLAN_STEPS.findIndex(([s]) => s === (progress?.step ?? (taken ? "reading" : "waiting")));
  const elapsed = since ? now - Date.parse(since) : null;
  const long = elapsed !== null && elapsed > (progress?.usual_ms !== undefined ? 2 * progress.usual_ms : LONG_WITHOUT_USUAL_MS);
  return (
    <div class="describe__steps">
      <ol>{PLAN_STEPS.map(([s, words], i) => (
        <li key={s} class={i < at ? "describe__step describe__step--done" : i === at ? "describe__step describe__step--now" : "describe__step"} aria-current={i === at ? "step" : undefined}>
          <span class="describe__step-mark" aria-hidden="true">{i < at ? "✓" : i === at ? <span class="describe__pulse" /> : ""}</span>
          <span>{words}{i === at && progress?.doing ? <span class="muted">{` · now ${progress.doing}`}</span> : null}</span>
        </li>
      ))}</ol>
      {progress && progress.corrections > 0 && <p class="muted">{`The loop sent the plan back ${progress.corrections === 1 ? "once" : `${progress.corrections} times`} to be put right, as it does with any plan that does not pass its checks: the agent is correcting it.`}</p>}
      {elapsed !== null && <p class="muted">{`Started at ${new Date(since!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${minutes(elapsed)} so far · ${progress?.usual_ms !== undefined ? `plans here usually take about ${minutes(progress.usual_ms)}` : USUAL_TEXT}.${long ? " This one is taking longer than usual; it carries on, and if it stops it shows under Needs a person." : ""}`}</p>}
    </div>
  );
}

function Planning({ words, since = null, progress = null, taken = false }: { words: string | null; since?: string | null; progress?: Progress | null; /** The line holds the plan, so a worker has taken it. */ taken?: boolean }): JSX.Element {
  return (
    <section class="panel connection describe" aria-labelledby="planning-title" role="status">
      <header class="connection__head"><h2 id="planning-title">Planning your product</h2></header>
      <p>The agent first reads whether your description asks for software. A question to research, such as who to sell to, comes back with the software that would serve it, for you to edit. Software is planned into stories with their acceptance criteria, grouped in epics, for you to review before anything is built.</p>
      <PlanningSteps since={since} progress={progress} taken={taken || since !== null} />
      {words !== null && <figure class="describe__words"><figcaption class="muted">What it is planning</figcaption><blockquote>{words}</blockquote></figure>}
      <WhatItDoes />
    </section>
  );
}

// Where the plan's stack came from, as the Product Owner reads it.
const STACK_SOURCE: Record<NonNullable<Extract<ProductPlanStatus, { kind: "proposed" }>["stack"]>["source"], string> = {
  declared: "declared by your Engineering Lead in Settings",
  described: "as your description says",
  code: "what the project's code already uses",
  assumed: "assumed by the agent: your description names none",
};

/**
 * Discards the plan and plans its words again with `addition` after them,
 * confirmed, so it is planned as written rather than read again.
 */
async function planAgainWith(plan: Extract<ProductPlanStatus, { kind: "proposed" }>, addition: string, what: string, setSaid: (s: Said) => void, onPlanned: (unit: string, words: string) => void): Promise<void> {
  setSaid({ tone: "wait", text: `Discarding this plan and planning it again ${what}…` });
  const gone = await discardPlan();
  if (!gone.ok) return setSaid({ tone: "bad", text: gone.detail });
  const words = `${plan.description!.trim()}\n\n${addition}`;
  const r = await describeProduct(words, true);
  if (!r.ok) return setSaid({ tone: "bad", text: r.detail });
  onPlanned(r.body.unit, words);
}

// The shortest change worth planning again for.
const MIN_CHANGE_CHARS = 10;

/** A change to the plan in the person's own words, planned again with the rest of the description kept. */
function PlanChange({ plan, onPlanned }: { plan: Extract<ProductPlanStatus, { kind: "proposed" }>; onPlanned: (unit: string, words: string) => void }): JSX.Element {
  const [text, setText] = useState("");
  const [said, setSaid] = useState<Said>(null);
  return (
    <details class="describe__change">
      <summary>Ask for a change</summary>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void planAgainWith(plan, `Change asked after reviewing the plan: ${text.trim()}`, "with your change", setSaid, onPlanned); }}>
        <label for="plan-change">The change, in your words</label>
        <textarea id="plan-change" class="text-input" rows={3} value={text} placeholder="Show the applicant the reason for a decline, and let a reviewer reopen a decision." onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <p class="muted">This plan is discarded and your description planned again with the change added; everything else in it is kept.</p>
        <span class="connection__actions"><button type="submit" class="action__button" disabled={said?.tone === "wait" || text.trim().length < MIN_CHANGE_CHARS}>Plan it again with this change</button></span>
      </form>
      {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
    </details>
  );
}

/** The stack the plan builds on, and, where the person or the agent chose it, planning the same words again on another. */
function PlanStack({ plan, canApprove, onPlanned }: { plan: Extract<ProductPlanStatus, { kind: "proposed" }>; canApprove: boolean; onPlanned: (unit: string, words: string) => void }): JSX.Element | null {
  const [other, setOther] = useState("");
  const [said, setSaid] = useState<Said>(null);
  if (!plan.stack) return null;
  const changeable = canApprove && plan.description !== undefined && (plan.stack.source === "assumed" || plan.stack.source === "described");
  const replan = (): Promise<void> => planAgainWith(plan, `Build it on ${other.trim()}.`, "on that stack", setSaid, onPlanned);
  return (
    <div class="describe__stack">
      <p><strong>Builds on:</strong> {plan.stack.name} <span class="muted">{`· ${STACK_SOURCE[plan.stack.source]}`}</span></p>
      {changeable && (
        <details>
          <summary>Plan it on another stack</summary>
          <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void replan(); }}>
            <label for="plan-stack">The stack to build on</label>
            <input id="plan-stack" class="text-input" value={other} placeholder="TypeScript, Next.js and PostgreSQL" onInput={(e) => setOther((e.target as HTMLInputElement).value)} />
            <span class="connection__actions"><button type="submit" class="action__button" disabled={said?.tone === "wait" || other.trim().length < 2}>Discard this plan and plan it again on it</button></span>
          </form>
          {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
        </details>
      )}
    </div>
  );
}

function Proposed({ plan, canApprove, onApproved, onDiscarded, onPlanned }: { plan: Extract<ProductPlanStatus, { kind: "proposed" }>; canApprove: boolean; onApproved: (skeleton: string, sent?: readonly string[]) => void; onDiscarded: () => void; onPlanned: (unit: string, words: string) => void }): JSX.Element {
  const [said, setSaid] = useState<Said>(null);
  const [confirming, setConfirming] = useState(false);
  // Which action is under way, so each button says its own and every one waits for it.
  const [doing, setDoing] = useState<"approve" | "all" | "discard" | null>(null);
  const busy = doing !== null;
  const revising = new Set((plan.revisions ?? []).map((r) => r.key)).size;
  const discard = async (): Promise<void> => {
    setDoing("discard");
    setSaid({ tone: "wait", text: `Discarding the plan and its ${plural(plan.stories, "story", "stories")}…` });
    const r = await discardPlan();
    setConfirming(false);
    setDoing(null);
    if (!r.ok) return setSaid({ tone: "bad", text: r.detail });
    onDiscarded();
  };
  const approve = async (): Promise<void> => {
    setDoing("approve");
    setSaid({ tone: "wait", text: `Approving: sending ${plan.skeleton} to the line…` });
    const r = await postAction({ kind: "intake", key: plan.skeleton });
    if (!r.ok) { setDoing(null); return setSaid({ tone: "bad", text: r.detail }); }
    // The click's own answer moves the page on: the plan's record reaches the board a few seconds later on the platform.
    onApproved(plan.skeleton, [plan.skeleton]);
  };
  // Every story sent at once, the first first: each is taken once the stories it waits for are done.
  const keys = (plan.items ?? []).map((i) => i.key);
  const approveAll = async (): Promise<void> => {
    setDoing("all");
    setSaid({ tone: "wait", text: `Approving: sending 1 of ${keys.length}…` });
    const r = await sendTickets(keys, (n) => setSaid({ tone: "wait", text: `Approving: sending ${n + 1} of ${keys.length}…` }));
    const sent = [...r.started, ...r.drafting];
    if (!sent.includes(plan.skeleton)) { setDoing(null); return setSaid({ tone: "bad", text: bulkSentText(r) }); }
    onApproved(plan.skeleton, sent);
  };
  const epics = plan.epics.length > 0 ? ` in ${plural(plan.epics.length, "epic", "epics")}` : "";
  return (
    <section class="panel connection describe" aria-labelledby="proposed-title">
      <header class="connection__head"><h2 id="proposed-title">Your plan is ready to review</h2></header>
      {plan.description && <figure class="describe__words"><figcaption class="muted">What you asked</figcaption><blockquote>{plan.description}</blockquote></figure>}
      {plan.reading && <p><strong>How the agent read it:</strong> {plan.reading}</p>}
      <p>{`${plural(plan.stories, "story", "stories")}${epics} wait in the backlog, each with its acceptance criteria${keys.length > 0 ? ": open one to read it" : ""}. Nothing is built until you approve: ${plan.skeleton} starts first${keys.length > 1 ? "; Approve and build all sends the rest too, each starting once the stories it waits for are done" : ", and every other story waits for you to send it"}.`}</p>
      <PlanStack plan={plan} canApprove={canApprove} onPlanned={onPlanned} />
      {revising > 0 && <p class="notice notice--wait" role="status">{`${plural(revising, "story changes", "stories change")} what an earlier story does, marked below: read ${revising === 1 ? "it" : "them"} before approving, since the earlier story's tests change with ${revising === 1 ? "it" : "them"}.`}</p>}
      <PlanAssumptions items={plan.items ?? []} />
      <PlanStories plan={plan} />
      <span class="connection__actions">
        {canApprove && keys.length > 1 && <button type="button" class="action__button action__button--primary" disabled={busy} onClick={() => void approveAll()}>{doing === "all" ? "Approving…" : "Approve and build all"}</button>}
        {canApprove && <button type="button" class={`action__button${keys.length > 1 ? "" : " action__button--primary"}`} disabled={busy} onClick={() => void approve()}>{doing === "approve" ? "Approving…" : keys.length > 1 ? "Approve the first story only" : "Approve the plan"}</button>}
        <Link class="action__button" href="/floor/backlog">Review it in the backlog</Link>
        {canApprove && !confirming && <button type="button" class="link-button" disabled={busy} onClick={() => setConfirming(true)}>Discard this plan</button>}
      </span>
      {canApprove && plan.description !== undefined && <PlanChange plan={plan} onPlanned={onPlanned} />}
      {confirming && (
        <p class="describe__confirm" role="alert">
          {`Discard the plan? Its ${plural(plan.stories, "story", "stories")} leave the backlog, and you can change the words and plan them again.`}
          <span class="connection__actions">
            <button type="button" class="action__button" disabled={busy} onClick={() => void discard()}>{doing === "discard" ? "Discarding…" : "Discard the plan and its stories"}</button>
            <button type="button" class="link-button" disabled={busy} onClick={() => setConfirming(false)}>Keep it</button>
          </span>
        </p>
      )}
      {!canApprove && <p class="muted">The Product Owner approves the plan.</p>}
      {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
    </section>
  );
}

/** A plan discarded before approval: the words asked, to change and plan again, read afresh. */
function Discarded({ plan, onPlanned }: { plan: Extract<ProductPlanStatus, { kind: "discarded" }>; onPlanned: (unit: string, words: string) => void }): JSX.Element {
  const [text, setText] = useState(plan.description ?? "");
  const [said, setSaid] = useState<Said>(null);
  const [busy, setBusy] = useState(false);
  const send = async (): Promise<void> => {
    setBusy(true);
    const r = await describeProduct(text);
    if (!r.ok) { setBusy(false); return setSaid({ tone: "bad", text: r.detail }); }
    onPlanned(r.body.unit, text);
  };
  return (
    <section class="panel connection describe" aria-labelledby="discarded-title">
      <header class="connection__head"><h2 id="discarded-title">Plan discarded</h2></header>
      <p>{`Its ${plural(plan.stories, "story", "stories")} left the backlog. Change the words if you want and plan them again: the agent reads them afresh, first whether they ask for software at all.`}</p>
      <form class="connection__form" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label for="discarded-text">What to plan</label>
        <textarea id="discarded-text" class="text-input" rows={7} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <span class="connection__actions"><button type="submit" class="action__button action__button--primary" disabled={busy || text.trim().length < 40}>{busy ? "Sending…" : "Plan it"}</button></span>
      </form>
      {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
      <WhatItDoes />
    </section>
  );
}

/**
 * Where a new product stands on the board: the description box while nothing
 * is on the line, the plan's reading when it found no product, its stories
 * waiting to be approved, and nothing once the skeleton is on the line.
 */
export function DescribeProduct({ initial = null, plan: givenPlan = null, noWork = true, canApprove = false, planActive = false, units = {} }: {
  /** The idea given when the project was started; read when absent. */
  initial?: { readonly description: string | null; readonly offer?: boolean; readonly planned_unit?: string; readonly agent_step?: string } | null;
  /** The latest plan's standing; read when absent. */
  plan?: ProductPlanStatus | null;
  /** Nothing is on the line yet, so the description box is offered. */
  noWork?: boolean;
  /** May send backlog tickets, which approving the plan does. */
  canApprove?: boolean;
  /** A planning unit is on the line now, from the board's own events: the plan is being written. */
  planActive?: boolean;
  /** The board's units now, by key: a plan whose first story is among them is approved, whatever the plan's record says yet. */
  units?: Readonly<Record<string, UnitOnBoard>>;
} = {}): JSX.Element | null {
  const [idea, setIdea] = useState(initial);
  const [plan, setPlan] = useState<ProductPlanStatus | null>(givenPlan);
  // A plan this page just asked for, with its words: shown queued until the line takes it.
  const [planning, setPlanningAs] = useState<{ readonly unit: string; readonly words: string } | null>(null);
  const setPlanning = (unit: string, words: string): void => setPlanningAs({ unit, words });
  const [approved, setApproved] = useState<string | null>(null);
  // Stories this page sent, shown as sent before the plan's record says so.
  const [sentNow, setSentNow] = useState<ReadonlySet<string>>(new Set());
  const sent = (keys: readonly string[]): void => setSentNow((s) => new Set([...s, ...keys]));
  // A plan discarded by this page's click: on the platform its record reaches the floor a few seconds later, so a read in between is not taken back to it.
  const discardedHere = useRef<string | null>(null);
  const read = (): void => void fetchProductPlan().then((r) => { if (r.ok && !(r.body.kind === "proposed" && r.body.unit === discardedHere.current)) setPlan(r.body); });
  // The click's own answer moves the page on, as approving does.
  const discarded = (p: Extract<ProductPlanStatus, { kind: "proposed" }>): void => {
    discardedHere.current = p.unit;
    setPlan({ kind: "discarded", unit: p.unit, stories: p.stories, ...(p.description !== undefined ? { description: p.description } : {}) });
  };
  useEffect(() => {
    if (!initial) void fetchProductIdea().then((r) => { if (r.ok) setIdea(r.body); });
    if (!givenPlan) read();
  }, []);
  // A plan being made is asked after until it lands, so its reading or its stories show without a reload.
  const waiting = planning?.unit ?? (plan?.kind === "planning" ? plan.unit : idea?.planned_unit && plan?.kind === "none" ? idea.planned_unit : null);
  // Landed: the plan's answer is in, a reading or stories, not only the server saying it is being written.
  const landed = plan !== null && plan.kind !== "none" && plan.kind !== "planning" && plan.unit === waiting;
  useEffect(() => {
    if (!planActive && plan?.kind !== "planning" && (!waiting || landed)) return undefined;
    const t = setInterval(read, PLAN_POLL_MS);
    return () => clearInterval(t);
  }, [waiting, landed, planActive]);
  // The board saw the planning unit finish: its plan is read at once, never left for the next poll.
  useEffect(() => {
    if (!planActive) read();
  }, [planActive]);
  // The words being planned: the ones just sent here, else the idea kept from the project's start.
  const words = planning?.words ?? idea?.description ?? null;
  // A plan being written stands in for the last answer, after a reload too, so nothing offers to plan again meanwhile.
  if (plan?.kind === "planning" || (planning && !landed)) {
    const unit = planning?.unit ?? (plan as Extract<ProductPlanStatus, { kind: "planning" }>).unit;
    const said = planning?.words ?? (plan?.kind === "planning" ? plan.description ?? null : null) ?? words;
    const since = plan?.kind === "planning" && plan.unit === unit ? plan.since ?? null : null;
    const progress = plan?.kind === "planning" && plan.unit === unit ? plan.progress ?? null : null;
    if (since || planActive) return <Planning words={said} since={since} progress={progress} taken={planActive} />;
    const kept = idea?.planned_unit === unit;
    return <Queued unit={unit} words={said} agentStep={idea?.agent_step ?? null} canEdit={kept} onEdited={(w, u) => { setPlanningAs(null); setIdea((i) => (i ? { ...i, description: w, planned_unit: u } : i)); }} />;
  }
  // A discarded plan is the last answer until another is written: a stopped planning unit is not one.
  if (plan?.kind === "discarded" && !planning) return <Discarded plan={plan} onPlanned={setPlanning} />;
  if (planActive && !landed && plan?.kind !== "proposed" && plan?.kind !== "triaged") return <Planning words={words} taken />;
  if (plan?.kind === "triaged") return <Triaged plan={plan} onPlanned={setPlanning} />;
  // Approved by this click or by the board's own state; the plan's record follows a few seconds later on the platform.
  const firstStory = plan?.kind === "proposed" || plan?.kind === "approved" ? plan.skeleton : null;
  const onLine = firstStory !== null ? units[firstStory] : undefined;
  const ended = (u: UnitOnBoard | undefined): boolean => u !== undefined && (u.state === "superseded" || u.state === "released" || u.state === "certified");
  const items = plan?.kind === "proposed" || plan?.kind === "approved" ? plan.items : undefined;
  // Followed until every story is done, or, with no stories read, until the first is.
  const done = items && items.length > 0 ? items.every((i) => ended(units[i.key])) : ended(onLine);
  if (firstStory !== null && (approved === firstStory || onLine !== undefined || plan?.kind === "approved") && !done) {
    return <Approved skeleton={firstStory} stories={plan?.kind === "proposed" ? plan.stories : null} unit={onLine} items={items} units={units} sentNow={sentNow} canApprove={canApprove} onSent={sent} />;
  }
  if (plan?.kind === "proposed") return <Proposed plan={plan} canApprove={canApprove} onApproved={(s, keys) => { setApproved(s); if (keys) sent(keys); read(); }} onDiscarded={() => discarded(plan)} onPlanned={setPlanning} />;
  // Planning is said only while the line holds the plan; queued, it says what it waits for and what it will plan.
  if (planActive) return <Planning words={words} taken />;
  if (waiting && !landed && plan?.kind !== "approved") {
    const kept = idea?.planned_unit === waiting;
    return <Queued unit={waiting} words={kept ? idea!.description : planning?.unit === waiting ? planning.words : null} agentStep={idea?.agent_step ?? null} canEdit={kept} onEdited={(words, unit) => { setPlanningAs(null); setIdea((i) => (i ? { ...i, description: words, planned_unit: unit } : i)); }} />;
  }
  // A project with code is never asked to describe a product: its plans come from Ask, and only their review shows here.
  if (!noWork || idea === null || idea.offer === false) return null;
  return <DescribeForm initial={idea?.description ?? ""} planned={idea?.planned_unit && plan?.kind !== "approved" ? idea.planned_unit : null} agentStep={idea?.agent_step ?? null} onPlanned={setPlanning} />;
}
