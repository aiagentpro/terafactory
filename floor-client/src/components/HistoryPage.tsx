// Signed history and the signed record page (docs/design.md §13.7,
// FR-FLOOR-02, FR-CERT-01..05, FR-PROV-01). Every record the viewer may
// read, newest first, with whether its chain and certificate verify; each
// opens on its own stable page. Nothing here signs, approves or changes
// anything: Export for audit, Open PR and the verify command only read.

import { OpenPr } from "./OpenPr.tsx";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { actOnLesson, fetchLessons, type LessonView, fetchHistory, fetchRecord, fetchTamperCheck, type TamperResult, type HistoryRecord, type HistoryView, type Me, type RecordDetail, type RecordResult } from "../api.ts";
import { ExportControl } from "./ExportControl.tsx";
import { AgentBadge, TicketKey } from "./Board.tsx";
import { Link } from "./Link.tsx";
import { Icon } from "./Icon.tsx";
import { agentName } from "../board.ts";

const STATE = {
  certified: { word: "Certified", glyph: "✓", tone: "pass" },
  held: { word: "Held", glyph: "✕", tone: "stop" },
  sealing: { word: "Sealing", glyph: "", tone: "wait" },
  // Not held by a failing check: nothing existed to certify it (ADR-110).
  first_change: { word: "First change", glyph: "", tone: "wait" },
} as const;

export function RecordBadge({ state }: { state: HistoryRecord["state"] }): JSX.Element {
  const s = STATE[state];
  return <span class={`pill pill--${s.tone}${state === "sealing" ? " pill--sealing" : ""}`}>{s.glyph && `${s.glyph} `}{s.word}</span>;
}

const shortDigest = (d: string | null): string => (d ? d.replace(/^sha256:/, "").slice(0, 12) : "not recorded");

export interface HistoryFilter {
  readonly state: "all" | HistoryRecord["state"];
  readonly agent: string;
  readonly from: string;
  readonly to: string;
}

/** Records matching the filter; dates are inclusive days in the viewer's time zone. */
export function filterHistory(records: readonly HistoryRecord[], f: HistoryFilter): HistoryRecord[] {
  const day = (iso: string): string => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  return records.filter((r) => (f.state === "all" || r.state === f.state)
    && (f.agent === "" || r.agent === f.agent)
    && (f.from === "" || day(r.decided_at) >= f.from)
    && (f.to === "" || day(r.decided_at) <= f.to));
}

export function HistoryBody({ history, initial = { state: "all", agent: "", from: "", to: "" } }: { history: HistoryView; initial?: HistoryFilter }): JSX.Element {
  const [f, setF] = useState<HistoryFilter>(initial);
  const agents = [...new Set(history.records.map((r) => r.agent).filter((a): a is string => a !== null))].sort();
  const shown = filterHistory(history.records, f);
  return (
    <section class="view" aria-labelledby="history-title">
      <header class="view__head">
        <h1 id="history-title">Signed history</h1>
        <p class="view__note">{`${history.verified} of ${history.records.length} ${history.records.length === 1 ? "record verifies" : "records verify"} against the chain.`}</p>
      </header>
      {history.broken.length > 0 && (
        <div class="notice notice--stop" role="alert">
          <p>The chain does not verify.</p>
          <ul>{history.broken.map((b) => <li key={b.record_id}><Link class="mono" href={`/records/${encodeURIComponent(b.record_id)}`}>{b.record_id}</Link>{`: ${b.reason}.`}</li>)}</ul>
        </div>
      )}
      <form class="view__head" onSubmit={(e) => e.preventDefault()} aria-label="Filter records">
        <label class="view-control"><span>State</span>
          <select value={f.state} onChange={(e) => setF({ ...f, state: (e.target as HTMLSelectElement).value as HistoryFilter["state"] })}>
            <option value="all">All</option><option value="certified">Certified</option><option value="held">Held</option><option value="sealing">Sealing</option>
          </select>
        </label>
        <label class="view-control"><span>Agent</span>
          <select value={f.agent} onChange={(e) => setF({ ...f, agent: (e.target as HTMLSelectElement).value })}>
            <option value="">All agents</option>
            {agents.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        <label class="view-control"><span>From</span><input class="text-input" type="date" value={f.from} onInput={(e) => setF({ ...f, from: (e.target as HTMLInputElement).value })} /></label>
        <label class="view-control"><span>To</span><input class="text-input" type="date" value={f.to} onInput={(e) => setF({ ...f, to: (e.target as HTMLInputElement).value })} /></label>
      </form>
      {history.records.length === 0 ? (
        <section class="empty"><h2>No signed records yet</h2><p>Each change the policy gate certifies or holds is recorded here, with its proof.</p></section>
      ) : shown.length === 0 ? <p class="empty-note">No record matches these filters.</p> : (
        <table class="detail-table">
          <thead><tr><th scope="col">Record</th><th scope="col">State</th><th scope="col">Unit</th><th scope="col">Agent</th><th scope="col">Revision</th><th scope="col">Digest</th><th scope="col">Chain</th><th scope="col">Decided</th></tr></thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.record_id}>
                <td><Link class="mono" href={`/records/${encodeURIComponent(r.record_id)}`}>{r.record_id}</Link></td>
                <td><RecordBadge state={r.state} />{r.state === "certified" && <span class="muted">{` ${sentence(r.assurance)}`}</span>}</td>
                <td class="mono">{r.unit_id}</td>
                <td>{r.agent ? <span class="card__agent"><AgentBadge agent={r.agent} />{r.agent}</span> : "Not recorded yet"}</td>
                <td class="mono">{r.revision ? r.revision.slice(0, 7) : "Not recorded yet"}</td>
                <td class="mono muted">{shortDigest(r.digest)}</td>
                <td>{r.integrity.status === "verified" ? "Verifies" : r.integrity.status === "pending" ? "Being signed" : "Does not verify"}</td>
                <td>{new Date(r.decided_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function HistoryPage(): JSX.Element {
  const [h, setH] = useState<Awaited<ReturnType<typeof fetchHistory>> | null>(null);
  useEffect(() => {
    void fetchHistory().then(setH);
  }, []);
  if (h === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading signed history" />;
  if (h.kind !== "ok") return <p class="notice">{`Signed history could not load: ${h.detail}.`}</p>;
  return <><HistoryBody history={h.history} /><LessonsPanel /></>;
}

/**
 * The factory's lessons (ADR-082 D4), for whoever sets policy: each
 * promoted into AGENTS.md, in their own words if they write some, or
 * dismissed. Nothing for anyone else (the server refuses them).
 */
export function LessonsPanel({ initial = null }: { initial?: readonly LessonView[] | null }): JSX.Element | null {
  const [lessons, setLessons] = useState<readonly LessonView[] | null>(initial);
  const [words, setWords] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const reload = (): void => void fetchLessons().then((r) => { if (r.ok) setLessons(r.body.lessons); });
  useEffect(() => {
    if (!initial) reload();
  }, []);
  if (!lessons) return null;
  const act = async (l: LessonView, action: "promote" | "dismiss"): Promise<void> => {
    setStatus(action === "promote" ? "Adding it to AGENTS.md." : "Dismissing it.");
    const r = await actOnLesson(l.heading, action, words[l.heading]);
    if (!r.ok) return setStatus(r.detail);
    setStatus(action === "promote" ? "Added to AGENTS.md as a policy change; agents read it once that reaches the default branch." : "Dismissed: agents no longer read it.");
    reload();
  };
  return (
    <section class="view lessons" aria-labelledby="lessons-title">
      <header class="view__head">
        <h2 id="lessons-title">Lessons the factory learned</h2>
        <p class="view__note">Kept on terafactory's records branch and read by every agent. Promote one into AGENTS.md to make it the team's own, or dismiss it.</p>
      </header>
      {status && <p class="notice" role="status" aria-live="polite">{status}</p>}
      {lessons.length === 0 ? <p class="muted">No lessons yet: each finished ticket adds one.</p> : (
        <ul class="lessons__list">
          {lessons.map((l) => (
            <li key={l.heading} class="lessons__item">
              <span class="chip">{l.section}</span>{l.date && <span class="muted">{` ${l.date}`}</span>}
              <pre class="lessons__body">{l.body}</pre>
              <label class="visually-hidden" for={`lesson-${l.heading}`}>In your words (optional)</label>
              <input id={`lesson-${l.heading}`} class="text-input" placeholder="In your words, for AGENTS.md (optional)" value={words[l.heading] ?? ""} onInput={(e) => setWords({ ...words, [l.heading]: (e.target as HTMLInputElement).value })} />
              <span class="connection__actions">
                <button type="button" class="action__button" onClick={() => void act(l, "promote")}>Promote to AGENTS.md</button>
                <button type="button" class="link-button" onClick={() => void act(l, "dismiss")}>Dismiss</button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The headline badge: who certified it, in words (canvas "Signed record"). */
function verdictLine(r: HistoryRecord): string {
  if (r.state === "sealing") return "Sealing: the record is being signed";
  if (r.state === "held") return "Held at the policy gate";
  if (r.state === "first_change") return "First change, not certified";
  return sentence(r.assurance);
}

/** label.ts wording starts lower-case for use mid-sentence; a badge starts with a capital. */
function sentence(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** One plain sentence on how the change was made and proved, from recorded facts only. */
export function recordSummary(d: RecordDetail): string {
  const r = d.record;
  const who = r.agent ?? "An agent not recorded yet";
  const tries = d.attempts === null ? "" : ` in ${d.attempts === 1 ? "one attempt" : `${d.attempts} attempts`}`;
  const rev = r.revision ? ` on revision ${r.revision.slice(0, 7)}` : "";
  const merged = r.merged_by ? `${r.merged_by} merged it without a certificate` : "it waits for a person to review and merge it";
  if (r.state === "first_change") return `${who} made this change${tries}. It was the project's first change, which its independent checks could not certify${rev}: ${merged}, and the checks it added certify every later change. The record is stored in your repository, not in our cloud.`;
  const proved = r.state === "held" ? `The policy gate held it${rev}: a required check did not pass.` : r.state === "sealing" ? `Its record is being written${rev}.` : `Every check the policy requires passed${rev}.`;
  return `${who} made this change${tries}. ${proved} The record is stored in your repository, not in our cloud.`;
}

const MARK = { ok: "✓", bad: "✕", none: "–" } as const;

function IntegrityRow({ tone, text }: { tone: keyof typeof MARK; text: string }): JSX.Element {
  return <li class={`integrity integrity--${tone}`}><span class="integrity__mark" aria-hidden="true">{MARK[tone]}</span>{text}</li>;
}

function evidenceLine(e: RecordDetail["evidence"]): string {
  if (e.status === "intact") return `Evidence: ${e.checked} ${e.checked === 1 ? "record" : "records"} re-checked, intact`;
  if (e.status === "not_checked") return "Evidence not checked here";
  const named = e.problems.filter((p) => p.gate_id !== null).map((p) => `${p.gate_id} ${p.reason.replace(/_/g, " ")}`);
  return `Evidence changed: ${named.length > 0 ? named.join("; ") : `${e.problems.length} of ${e.checked} records`}`;
}

/** "See what tampering does": the real checks on copies changed in memory; nothing is saved. */
export function TamperPanel({ id, initial }: { id: string; initial?: TamperResult }): JSX.Element {
  const [result, setResult] = useState<TamperResult | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const run = (): void => {
    setBusy(true);
    void fetchTamperCheck(id).then((r) => {
      setResult(r);
      setBusy(false);
    });
  };
  return (
    <section class="record__panel" aria-labelledby="tamper-title">
      <h2 id="tamper-title">Try to tamper with it</h2>
      <p class="muted">Changes a copy of this certificate and of one evidence record in memory, then runs the same checks as <span class="mono">terafactory certify verify</span>. Nothing is saved.</p>
      <button type="button" class="action__button" onClick={run} disabled={busy} aria-busy={busy}>{busy ? "Checking…" : result ? "Run it again" : "See what tampering does"}</button>
      {result?.kind === "error" && <p class="notice" role="alert">{`The check could not run: ${result.detail}.`}</p>}
      {result?.kind === "ok" && (
        <ul class="integrity-list" aria-live="polite">
          {[result.check.certificate, ...(result.check.evidence ? [result.check.evidence] : [])].map((t) => (
            <IntegrityRow key={t.changed} tone={t.refused ? "ok" : "bad"} text={`${t.changed[0]!.toUpperCase()}${t.changed.slice(1)}: ${t.refused ? `refused (${t.result})` : "still verified"}`} />
          ))}
          {result.check.evidence === null && <IntegrityRow tone="none" text="Evidence is not in this repository, so only the certificate was tried" />}
          <IntegrityRow tone={result.check.original_intact ? "ok" : "bad"} text={result.check.original_intact ? "The original certificate and evidence are unchanged and still verify" : "The original no longer verifies"} />
        </ul>
      )}
    </section>
  );
}

export function RecordBody({ result, me }: { result: RecordResult; me?: Pick<Me, "roles" | "actions"> }): JSX.Element {
  if (result.kind !== "ok") {
    return <p class="notice">{result.kind === "missing" ? "There is no such record." : result.kind === "denied" ? "Your roles do not include this record." : `The record could not load: ${result.detail}.`}</p>;
  }
  const d = result.detail;
  const r = d.record;
  const sig = d.signature;
  const tone = r.state === "certified" ? (r.self_certified ? "wait" : "pass") : r.state === "held" ? "stop" : "wait";
  return (
    <article class="record" aria-labelledby="record-title">
      <nav class="record__crumbs" aria-label="Breadcrumb"><Link href="/">Floor</Link><span aria-hidden="true">/</span><Link href="/history">Signed history</Link><span aria-hidden="true">/</span><TicketKey unitId={r.unit_id} source={d.source ?? null} url={d.url} /></nav>
      <header class="record__head">
        <div class="record__intro">
          <span class={`pill pill--${tone} record__badge`}>{r.state === "certified" ? "✓ " : r.state === "held" ? "✕ " : ""}{verdictLine(r)}</span>
          <h1 id="record-title">{d.title ?? r.unit_id}</h1>
          <p class="record__summary">{recordSummary(d)}</p>
          <span class="mono muted">{r.record_id}</span>
        </div>
        <div class="record__actions">
          {me && <ExportControl me={me} runId={r.run_id} unitId={r.unit_id} />}
          <span class="muted">{d.pr !== null ? <OpenPr number={d.pr.number} url={d.pr.url} /> : "No pull request recorded"}</span>
          {d.verify_command && <code class="mono record__verify">{d.verify_command}</code>}
        </div>
      </header>
      {r.integrity.status === "broken" && <p class="notice notice--stop" role="alert">{`This record does not verify: ${r.integrity.reason}.`}</p>}
      <div class="record__panels">
        <section class="record__panel" aria-labelledby="who-title">
          <header class="record__panel-head">
            <h2 id="who-title">Who made this change</h2>
            <span class="muted">Session provenance, captured by the runner, not reported by the agent</span>
          </header>
          {d.provenance === null ? <p class="empty-note">Hidden for your role.</p> : (
            <dl class="record__facts">{d.provenance.map((p) => <div key={p.field}><dt>{p.field}</dt><dd>{p.value === null ? <span class="muted">Not recorded yet</span> : /^sha256:[0-9a-f]{64}$/.test(p.value) ? <span class="mono" title={p.value}>{`${p.value.slice(0, 19)}…`}</span> : p.value}</dd></div>)}</dl>
          )}
        </section>
        <section class="record__panel" aria-labelledby="proved-title">
          <header class="record__panel-head">
            <h2 id="proved-title">What proved it</h2>
            <span class="muted">{d.policy ? `Policy ${d.policy.digest.replace(/^sha256:/, "").slice(0, 7)} from ${d.policy.ref}, never from the change itself` : "Policy not recorded yet"}</span>
          </header>
          {d.checks === null ? <p class="empty-note">{r.certificate_id ? "Hidden for your role." : "Not recorded yet."}</p> : (
            <ul class="record__checks">
              {d.checks.map((c) => (
                <li key={c.gate_id}>
                  <span class={`check check--${c.outcome.toLowerCase()}`} aria-hidden="true">{{ PASS: "✓", FAIL: "✕", INCONCLUSIVE: "?", NOT_RUN: "" }[c.outcome as "PASS"] ?? ""}</span>
                  <span class="record__check"><strong>{c.gate_id}</strong><span class="muted">{`${{ PASS: "Passed", FAIL: "Failed", INCONCLUSIVE: "Unclear", NOT_RUN: "Not run" }[c.outcome as "PASS"] ?? c.outcome}${c.required ? "" : ", optional"}`}</span></span>
                  <span class="mono muted">{c.evidence_id ?? "Hidden for your role"}</span>
                </li>
              ))}
            </ul>
          )}
          <p class="record__caveat">Certified means every required check passed with evidence on this exact revision. Release still follows your environment policy.</p>
        </section>
        <div class="record__side">
          <section class="record__panel" aria-labelledby="sig-title">
            <h2 id="sig-title">Signature</h2>
            <ul class="integrity-list">
              <IntegrityRow tone={sig.status === "valid" ? "ok" : sig.status === "invalid" ? "bad" : "none"} text={sig.status === "valid" ? `Valid, key ${sig.key_id}` : sig.status === "invalid" ? `Does not verify: ${sig.reason}` : sig.status === "unsigned" ? `Not signed: ${sig.reason}` : "Not checked here"} />
              <IntegrityRow tone={d.evidence_root === "match" ? "ok" : d.evidence_root === "mismatch" ? "bad" : "none"} text={d.evidence_root === "match" ? `Evidence root matches ${d.checks?.length ?? 0} records` : d.evidence_root === "mismatch" ? "Evidence root does not match the checks" : "Evidence root not recorded"} />
              <IntegrityRow tone={d.evidence.status === "intact" ? "ok" : d.evidence.status === "changed" ? "bad" : "none"} text={evidenceLine(d.evidence)} />
              <IntegrityRow tone={d.in_toto === "present" ? "ok" : d.in_toto === "mismatch" ? "bad" : "none"} text={d.in_toto === "present" ? "in-toto statement attached" : d.in_toto === "mismatch" ? "in-toto statement does not match" : "in-toto statement missing"} />
            </ul>
          </section>
          {r.integrity.status === "verified" && sig.status === "valid" && <TamperPanel id={r.record_id} />}
          <section class="record__panel record__chain" aria-labelledby="chain-title">
            <h2 id="chain-title">Chain</h2>
            <ol class="chain">
              <li class="chain__block">{d.previous ? <Link class="mono" href={`/records/${encodeURIComponent(d.previous)}`}>{d.previous}</Link> : <span class="muted">No earlier record</span>}<span class="muted">Previous record</span></li>
              <li class={`chain__block chain__block--this${r.integrity.status === "broken" ? " chain__block--broken" : ""}`}><span class="mono">{r.unit_id}{r.digest ? ` · ${r.digest.replace(/^sha256:/, "").slice(0, 8)}` : ""}</span><span class="muted">{r.integrity.status === "verified" ? "This change, verifies" : r.integrity.status === "pending" ? "This change, being signed" : "This change, does not verify"}</span></li>
              <li class="chain__block">{d.next ? <Link class="mono" href={`/records/${encodeURIComponent(d.next)}`}>{d.next}</Link> : <span class="muted">No later record</span>}<span class="muted">Next record</span></li>
            </ol>
            {d.storage && <p class="record__stored">Stored at <span class="mono">{d.storage.certificate}</span>{d.storage.statement ? <> and <span class="mono">{d.storage.statement}</span></> : null} in your repository. Change or remove it and the chain stops verifying.</p>}
          </section>
        </div>
      </div>
    </article>
  );
}

export function RecordPage({ id, me }: { id: string; me?: Pick<Me, "roles" | "actions"> }): JSX.Element {
  const [r, setR] = useState<RecordResult | null>(null);
  useEffect(() => {
    setR(null);
    void fetchRecord(id).then(setR);
  }, [id]);
  return r === null ? <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the record" /> : <RecordBody result={r} {...(me ? { me } : {})} />;
}

/** How many records the Signed history strip shows; the rest are one click away in History. */
export const STRIP_RECORDS = 6;

interface StripBlock {
  readonly id: string;
  readonly state: HistoryRecord["state"];
  readonly unit: string;
  readonly agent: string | null;
  readonly digest: string | null;
}

/**
 * The newest records as linked blocks under the board, joined as a chain,
 * with how many of all the viewer's records verify (§13.7 Signed history
 * strip). Uses the verified history when it has loaded, else the read
 * model's newest decisions without digests.
 */
export function SignedStrip({ state, history = null }: { state: FactoryState; history?: HistoryView | null }): JSX.Element | null {
  const blocks: StripBlock[] = history
    ? history.records.slice(0, STRIP_RECORDS).map((r) => ({ id: r.record_id, state: r.state, unit: r.unit_id, agent: r.agent, digest: r.digest }))
    : (state.recent_certificates ?? []).slice(0, STRIP_RECORDS).map((c) => ({ id: c.certificate_id ?? c.event_id, state: c.verdict === "CERTIFIED" ? "certified" as const : "held" as const, unit: c.unit_id, agent: c.agent, digest: null }));
  const chain = history === null ? null : history.broken.length === 0
    ? `Chain verified, ${history.verified.toLocaleString()} ${history.verified === 1 ? "record" : "records"}`
    : `Chain does not verify: ${history.broken.length} of ${history.records.length} ${history.records.length === 1 ? "record" : "records"}`;
  const decided = new Map((history?.records ?? []).map((r) => [r.record_id, r.decided_at]));
  return (
    <section class="strip" aria-labelledby="strip-title">
      <header class="strip__head">
        <div class="strip__heading">
          <h2 id="strip-title">Signed history</h2>
          <span class="muted" title="Each record holds the agent, the policy it ran under, the checks that proved it and every person who stepped in, for any agent.">Every certified or held change, signed and kept in your repository</span>
        </div>
        {chain && <Link class={`strip__chain${history && history.broken.length > 0 ? " strip__chain--broken" : ""}`} href="/history"><Icon name="shield" size={14} />{chain}</Link>}
        <Link class="strip__all" href="/history">All records<Icon name="arrow" size={12} /></Link>
      </header>
      {blocks.length === 0 ? <p class="empty-note">No signed records yet. Each change the policy gate certifies or holds is recorded here.</p> : (
        <ol class="strip__list">
          {blocks.map((b, i) => (
            <li key={b.id} class="strip__item">
              {i > 0 && <span class="strip__link" aria-hidden="true" />}
              <Link class={`strip__block strip__block--${b.state}${b.state === "sealing" ? " sealing" : ""}`} href={`/records/${encodeURIComponent(b.id)}`} title={b.digest ? `Record digest ${b.digest.replace(/^sha256:/, "")}` : "Digest not recorded"}>
                <span class="strip__top"><RecordBadge state={b.state} />{decided.get(b.id) && <span class="strip__when">{ago(decided.get(b.id)!)}</span>}</span>
                <span class="strip__unit">{b.unit}</span>
                <span class="strip__agent">{b.agent ? <><AgentBadge agent={b.agent} size={16} />{agentName(b.agent)}</> : "No agent recorded"}</span>
                <span class="mono muted strip__digest">{b.digest ? b.digest.replace(/^sha256:/, "").slice(0, 10) : "digest not recorded"}</span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** How long ago an ISO time was, in the largest whole unit: "just now", "5 min ago", "3 h ago", "2 d ago". */
function ago(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}
