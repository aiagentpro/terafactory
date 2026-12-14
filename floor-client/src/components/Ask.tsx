// Ask (ADR-111): a person's conversation with the project's agent, in a
// panel beside whatever page they are on. The agent reads the code and the
// floor's records and changes nothing; when it has summarised what to build,
// Plan this turns the summary into a plan held for approval (ADR-109).

import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { askAgent, attachToConversation, fetchConversation, fetchConversations, fetchDocuments, planFromConversation, type AskDocument, type ConversationView } from "../api.ts";
import { Icon } from "./Icon.tsx";

// While the agent answers, how often the panel reads the conversation again.
const ANSWER_POLL_MS = 3_000;
const REQUIREMENTS_BLOCK = /```requirements\s*\n[\s\S]*?```/g;
// Ways to start that fit any project: each fills the box, to edit before sending.
const STARTERS = [
  "Help me work out the requirements for a new feature",
  "Suggest enhancements we could make next, and what each would take",
  "What does the code do today, and how is it built?",
  "Is anything stopped on the floor, and what does it need from me?",
] as const;
// What a document given with no message asks for, in the box to edit.
const READ_THE_DOCUMENT = "Read the attached requirements and help me plan what they describe.";

/** Opens the panel from anywhere on the page: the header's or the rail's Ask. */
const bus = typeof EventTarget === "undefined" ? null : new EventTarget();
export function openAsk(): void {
  bus?.dispatchEvent(new Event("open"));
}

type Turn = ConversationView["turns"][number];

/** An agent's answer as prose, its requirements block shown apart under Plan this. */
const prose = (t: Turn): string => t.text.replace(REQUIREMENTS_BLOCK, "").trim();

function TurnView({ turn, who }: { turn: Turn; who: string }): JSX.Element {
  if (turn.role === "person") return <li class="ask__turn ask__turn--person"><span class="ask__who">{who}</span><p>{turn.text}</p></li>;
  return (
    <li class="ask__turn">
      <span class="ask__who">The agent{turn.cost_usd !== undefined && turn.cost_usd > 0 ? <span class="muted">{` · $${turn.cost_usd.toFixed(2)}`}</span> : null}</span>
      {turn.pending ? <p class="muted" role="status">Reading your code and the floor…</p>
        : turn.failed ? <p class="connection__status--bad">{`No answer: ${turn.failed}`}</p>
        : <p>{prose(turn) || "Summarised below."}</p>}
    </li>
  );
}

// Bytes per String.fromCharCode call: well under any engine's argument limit.
const BASE64_CHUNK = 0x8000;

/** A chosen file as the floor reads it: Markdown and text as text, a Word or PDF file as its bytes. */
async function fileDocument(file: File): Promise<AskDocument> {
  if (!/\.(docx|pdf)$/i.test(file.name)) return { name: file.name, text: await file.text() };
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
  return { name: file.name, data: btoa(binary) };
}

/** A requirements document for the conversation: uploaded, or one already in the repository; `give` says why it was refused, or null. */
function Attach({ give }: { give: (doc: AskDocument, name: string) => Promise<string | null> }): JSX.Element {
  const [docs, setDocs] = useState<readonly string[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => void fetchDocuments().then((r) => setDocs(r.ok ? r.body.documents : [])), []);
  const upload = async (file: File): Promise<void> => setProblem(await give(await fileDocument(file), file.name));
  const pick = async (path: string): Promise<void> => setProblem(await give({ path }, path));
  return (
    <div class="ask__attach">
      <label class="action__button" title="A Word document (.docx), a PDF with text, Markdown or plain text, up to 10 MB">
        Attach requirements
        <input type="file" accept=".docx,.pdf,.md,.markdown,.txt,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf,text/markdown,text/plain" class="visually-hidden" onChange={(e) => { const f = (e.target as HTMLInputElement).files?.[0]; if (f) void upload(f); }} />
      </label>
      {docs && docs.length > 0 && (
        <select class="text-input" aria-label="A document in the repository" value="" onChange={(e) => { const v = (e.target as HTMLSelectElement).value; if (v) void pick(v); }}>
          <option value="">Or one in the repository…</option>
          {docs.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      )}
      {problem && <span class="connection__status--bad">{problem}</span>}
    </div>
  );
}

export function AskPanel({ onClose, initial = null }: { onClose: () => void; initial?: ConversationView | null }): JSX.Element {
  const [c, setC] = useState<ConversationView | null>(initial);
  const [past, setPast] = useState<readonly { readonly id: string; readonly first: string }[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ readonly tone: "ok" | "bad"; readonly text: string } | null>(null);
  // A document chosen before the first message: sent with it, so the agent reads it from the start.
  const [given, setGiven] = useState<{ readonly doc: AskDocument; readonly name: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => void fetchConversations().then((r) => { if (r.ok) setPast(r.body.conversations); }), []);
  const pending = c?.turns.at(-1)?.pending === true;
  useEffect(() => {
    if (!c || !pending) return undefined;
    const t = setInterval(() => void fetchConversation(c.id).then((r) => { if (r.ok) setC(r.body); }), ANSWER_POLL_MS);
    return () => clearInterval(t);
  }, [c?.id, pending]);
  useEffect(() => end.current?.scrollIntoView?.({ block: "end" }), [c?.turns.length, pending]);
  const send = async (): Promise<void> => {
    setBusy(true);
    setSaid(null);
    const r = await askAgent(c?.id ?? null, text, given?.doc);
    setBusy(false);
    if (!r.ok) return setSaid({ tone: "bad", text: r.detail });
    setText("");
    setGiven(null);
    setC(r.body.conversation);
  };
  const start = (words: string): void => {
    setText(words);
    box.current?.focus();
  };
  // In a conversation a document is attached at once; before one, it waits for the first message.
  const give = async (doc: AskDocument, name: string): Promise<string | null> => {
    if (!c) {
      setGiven({ doc, name });
      setText((now) => (now.trim() === "" ? READ_THE_DOCUMENT : now));
      return null;
    }
    const r = await attachToConversation(c.id, doc);
    if (!r.ok) return r.detail;
    setC(r.body.conversation);
    return null;
  };
  const plan = async (): Promise<void> => {
    if (!c) return;
    const r = await planFromConversation(c.id);
    if (!r.ok) return setSaid({ tone: "bad", text: r.detail });
    setSaid({ tone: "ok", text: `Planning it as ${r.body.unit}. Its stories reach the backlog for you to review and approve in a few minutes; nothing is built before that.` });
    void fetchConversation(c.id).then((x) => { if (x.ok) setC(x.body); });
  };
  const open = (id: string): void => void fetchConversation(id).then((r) => { if (r.ok) { setC(r.body); setSaid(null); } });
  return (
    <aside class="ask" aria-labelledby="ask-title">
      <header class="ask__head">
        <h2 id="ask-title">Ask</h2>
        <span class="ask__head-actions">
          {c && <button type="button" class="link-button" onClick={() => { setC(null); setSaid(null); setGiven(null); }}>New conversation</button>}
          <button type="button" class="icon-button" aria-label="Close Ask" onClick={onClose}>×</button>
        </span>
      </header>
      <p class="muted ask__lead">Plan new work, or ask what is happening on the floor. The agent reads your code and the floor; it changes nothing, and nothing is built until you approve a plan.</p>
      {!c && past.length > 0 && (
        <details class="ask__past">
          <summary>Earlier conversations ({past.length})</summary>
          <ul>{past.map((p) => <li key={p.id}><button type="button" class="link-button" onClick={() => open(p.id)}>{p.first || "Untitled"}</button></li>)}</ul>
        </details>
      )}
      <div class="ask__body">
        {!c && (
          <section class="ask__start" aria-labelledby="ask-start-title">
            <h3 id="ask-start-title">Start from</h3>
            <ul>{STARTERS.map((s) => <li key={s}><button type="button" class="ask__starter" onClick={() => start(s)}>{s}</button></li>)}</ul>
            <p class="muted">Or attach a requirements document or PRD below (Word, PDF, Markdown or text), and the agent reads it with your first message.</p>
          </section>
        )}
        {c && <ol class="ask__turns">{c.turns.map((t, i) => <TurnView key={i} turn={t} who={c.by} />)}</ol>}
        {c?.document && <p class="muted ask__doc">{`Attached: ${c.document.name}`}</p>}
        {c?.requirements && !pending && (
          <section class="ask__plan" aria-labelledby="ask-plan-title">
            <h3 id="ask-plan-title">What to build</h3>
            <p>{c.requirements}</p>
            {c.planned_unit
              ? <p class="muted">{`Planned as ${c.planned_unit}. Review its stories in the backlog and approve the plan.`}</p>
              : <button type="button" class="action__button action__button--primary" onClick={() => void plan()}>Plan this</button>}
          </section>
        )}
        <div ref={end} />
      </div>
      <form class="ask__compose" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        {given && <p class="ask__given"><span>{`Attached: ${given.name}`}</span><button type="button" class="link-button" onClick={() => setGiven(null)}>Remove</button></p>}
        <textarea ref={box} class="text-input" rows={3} aria-label="Your message" placeholder={c ? "Reply…" : "What do you need?"} value={text} disabled={pending} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }} />
        <span class="ask__compose-actions">
          <button type="submit" class="action__button action__button--primary" disabled={busy || pending || text.trim() === ""}>{pending ? "Answering…" : "Send"}</button>
          {!pending && !given && <Attach give={give} />}
        </span>
        {said && <p class={`connection__status connection__status--${said.tone}`} role="status" aria-live="polite">{said.text}</p>}
      </form>
    </aside>
  );
}

/** The panel, mounted once per page, opened by Ask. */
export function AskDrawer(): JSX.Element | null {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = (): void => setOpen(true);
    bus?.addEventListener("open", show);
    return () => bus?.removeEventListener("open", show);
  }, []);
  return open ? <AskPanel onClose={() => setOpen(false)} /> : null;
}

/** The Ask control, in the rail and the floor's header. */
export function AskButton({ class: cls = "action__button", paused = false }: { class?: string; /** The floor is reconnecting or stale: every control waits, Ask with them. */ paused?: boolean }): JSX.Element {
  return <button type="button" class={cls} onClick={openAsk} disabled={paused}><Icon name="ask" size={14} />Ask</button>;
}
