// The floor-level views (docs/design.md §13.7, PRD §8.2): andon inbox, DAG
// with blast radius, timeline, cost, throughput and the read-only policy.
// Each opens from the floor in the same shell, reads the same live view and
// says plainly when it has nothing to show.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { fetchPolicy, type PolicyResult } from "../api.ts";
import { money, recordedMoney, spentText } from "../board.ts";
import {
  andonInbox, blastRadius, costView, dagView, FLOOR_VIEWS, INBOX_FILTERS, throughputView, timelineView,
  type CostSort, type FloorViewId, type InboxFilter, type InboxSort,
} from "../views.ts";
import { agentColour } from "../tokens.ts";
import { Link } from "./Link.tsx";
import { AnswerBox, type Allowed } from "./Controls.tsx";

/** Tooltip on the tab that names the lean term the view comes from. */
const ANDON_HINT = "The andon: every unit the line stopped or could not judge, and what a person can do next.";

export function FloorTabs({ current, needsPerson }: { current: FloorViewId; needsPerson?: number }): JSX.Element {
  return (
    <nav class="floor-tabs" aria-label="Floor views">
      {FLOOR_VIEWS.map(([id, label]) => (
        <Link key={id} href={id === "board" ? "/" : `/floor/${id}`} aria-current={id === current ? "page" : undefined} {...(id === "andon" ? { title: ANDON_HINT } : {})}>
          {label}
          {id === "andon" && needsPerson !== undefined && <span class={needsPerson > 0 ? "tab-count tab-count--due" : "tab-count"}>{needsPerson}</span>}
        </Link>
      ))}
    </nav>
  );
}

function Empty({ title, children }: { title: string; children: string }): JSX.Element {
  return <section class="empty"><h2>{title}</h2><p>{children}</p></section>;
}

const when = (iso: string | null): string => (iso ? new Date(iso).toLocaleString() : "Not recorded yet");
const STATE_WORD: Readonly<Record<string, string>> = {
  queued: "In backlog", planned: "Planned", building: "Building", verifying: "Testing", certified: "Certified",
  releasing: "Releasing", released: "Released", halted: "Stopped", superseded: "Superseded", outside: "Not on this floor",
};

function SortSelect<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }): JSX.Element {
  return (
    <label class="view-control">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange((e.target as HTMLSelectElement).value as T)}>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </label>
  );
}

export function AndonInboxView({ state, initialSort = "oldest", initialFilter = "all", allowed, paused = false }: { state: FactoryState; initialSort?: InboxSort; initialFilter?: InboxFilter; /** May answer a builder's questions here (enter_work). */ allowed?: Allowed; paused?: boolean }): JSX.Element {
  const [sort, setSort] = useState<InboxSort>(initialSort);
  const [filter, setFilter] = useState<InboxFilter>(initialFilter);
  const items = andonInbox(state, sort, filter);
  return (
    <section class="view" aria-labelledby="inbox-title">
      <header class="view__head">
        <h2 id="inbox-title">Needs a person</h2>
        <SortSelect label="Show" value={filter} onChange={setFilter} options={INBOX_FILTERS} />
        <SortSelect label="Sort by" value={sort} onChange={setSort} options={[["oldest", "Oldest first"], ["station", "Station"], ["unit", "Unit"]]} />
      </header>
      {items.length === 0 ? (
        <Empty title="Nothing needs a person">{filter === "all" ? "No unit is stopped, waits for an answer or has a check that came back unclear." : "Nothing matches this filter."}</Empty>
      ) : (
        <table class="detail-table">
          <thead><tr><th scope="col">Unit</th><th scope="col">Status</th><th scope="col">Station</th><th scope="col">Cause</th><th scope="col">Recovery</th><th scope="col">Since</th></tr></thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.unitId}>
                <td><Link class="mono" href={`/units/${encodeURIComponent(i.unitId)}`}>{i.unitId}</Link></td>
                <td>{i.kind === "stopped" ? <span class="pill pill--stop">Stopped</span> : i.kind === "approval" ? <span class="pill pill--pass">Awaiting approval</span> : i.kind === "answer" ? <span class="pill pill--wait">Needs an answer</span> : <span class="pill pill--wait">Unclear</span>}</td>
                <td>{i.station}</td>
                <td>
                  {i.cause}
                  {i.question && <ol class="inbox__questions">{i.question.questions.map((q, n) => <li key={n}>{q}</li>)}</ol>}
                  {i.question && allowed?.add_work && <AnswerBox unitId={i.unitId} questions={i.question.questions} paused={paused} />}
                </td>
                <td>{i.recovery.length > 0 ? i.recovery.join(" or ") : "None named"}</td>
                <td>{when(i.since)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Column width and row height of the DAG layout, in SVG units. */
const DAG_COL = 190;
const DAG_ROW = 64;

export function DagViewPanel({ state, initialSelected = null }: { state: FactoryState; initialSelected?: string | null }): JSX.Element {
  const dag = dagView(state);
  const [selected, setSelected] = useState<string | null>(initialSelected);
  if (dag.nodes.length === 0 && dag.independent.length === 0) return <section class="view"><h2>Dependencies</h2><Empty title="No units yet">Units and the tickets that block them appear here once work is on the line.</Empty></section>;
  const rowsAt = new Map<number, number>();
  const pos = new Map(dag.nodes.map((n) => {
    const row = rowsAt.get(n.depth) ?? 0;
    rowsAt.set(n.depth, row + 1);
    return [n.id, { x: 16 + n.depth * DAG_COL, y: 16 + row * DAG_ROW }];
  }));
  const height = 32 + Math.max(0, ...rowsAt.values()) * DAG_ROW;
  const width = 32 + (dag.depth + 1) * DAG_COL;
  const radius = selected ? new Set(blastRadius(dag, selected)) : new Set<string>();
  return (
    <section class="view" aria-labelledby="dag-title">
      <header class="view__head">
        <h2 id="dag-title">Dependencies</h2>
        <p class="view__note">{dag.edges.length === 0 ? "No unit waits on another." : "Select a unit to see everything that waits on it."}</p>
      </header>
      {selected && <p class="view__note" role="status">{radius.size === 0 ? `Nothing waits on ${selected}.` : `${radius.size} ${radius.size === 1 ? "unit waits" : "units wait"} on ${selected}: ${[...radius].join(", ")}.`}</p>}
      {dag.nodes.length > 0 && <div class="dag-scroll">
        <svg class="dag" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${dag.nodes.length} units and ${dag.edges.length} dependencies`}>
          {dag.edges.map((e) => {
            const a = pos.get(e.from)!;
            const b = pos.get(e.to)!;
            const hot = selected !== null && (e.from === selected || radius.has(e.from)) && radius.has(e.to);
            return <path key={`${e.from}-${e.to}`} class={`dag__edge${hot ? " dag__edge--hot" : ""}`} d={`M${a.x + 150},${a.y + 20} C${a.x + 170},${a.y + 20} ${b.x - 20},${b.y + 20} ${b.x},${b.y + 20}`} />;
          })}
        </svg>
        <ul class="dag__nodes" style={{ width: `${width}px`, height: `${height}px` }}>
          {dag.nodes.map((n) => {
            const p = pos.get(n.id)!;
            const cls = `dag__node dag__node--${n.state}${n.id === selected ? " dag__node--selected" : ""}${radius.has(n.id) ? " dag__node--hit" : ""}`;
            return (
              <li key={n.id} style={{ left: `${p.x}px`, top: `${p.y}px` }}>
                <button type="button" class={cls} aria-pressed={n.id === selected} onClick={() => setSelected(n.id === selected ? null : n.id)}>
                  <span class="mono">{n.id}</span>
                  <span class="dag__state">{STATE_WORD[n.state] ?? n.state}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>}
      {dag.independent.length > 0 && (
        <>
          <h3 class="view__sub">{`Independent: ${dag.independent.length} ${dag.independent.length === 1 ? "unit waits" : "units wait"} on nothing and block nothing`}</h3>
          <ul class="dag__grid">
            {dag.independent.map((n) => (
              <li key={n.id}>
                <Link class={`dag__node dag__node--${n.state}`} href={`/units/${encodeURIComponent(n.id)}`}>
                  <span class="mono">{n.id}</span>
                  <span class="dag__state">{STATE_WORD[n.state] ?? n.state}</span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function TimelinePanel({ state, now }: { state: FactoryState; now: number }): JSX.Element {
  const t = timelineView(state, now);
  const span = t.to - t.from;
  const pct = (x: number): string => `${((x - t.from) / span) * 100}%`;
  return (
    <section class="view" aria-labelledby="timeline-title">
      <header class="view__head">
        <h2 id="timeline-title">Timeline</h2>
        <p class="view__note">{`Attempts from ${new Date(t.from).toLocaleTimeString()} to now. At most ${t.peakParallel} ran at once.`}</p>
      </header>
      {t.rows.length === 0 ? <Empty title="No attempts in the last 24 hours">Each agent attempt appears here as a bar from start to finish once it ends.</Empty> : (
        <ol class="timeline">
          {t.rows.map((r) => (
            <li key={r.unitId} class="timeline__row">
              <Link class="mono timeline__unit" href={`/units/${encodeURIComponent(r.unitId)}`}>{r.unitId}</Link>
              <span class="timeline__track">
                {r.bars.map((b) => (
                  <span key={b.attemptNo} class="timeline__bar" style={{ left: pct(b.start), width: `max(3px, ${((b.end - b.start) / span) * 100}%)`, background: r.agent ? agentColour(r.agent) : undefined }}
                    title={`${r.unitId} attempt ${b.attemptNo}: ${new Date(b.start).toLocaleTimeString()} to ${new Date(b.end).toLocaleTimeString()}, ${b.outcome}`}>
                    <span class="visually-hidden">{`Attempt ${b.attemptNo} by ${r.agent ?? "an unrecorded agent"}, ${new Date(b.start).toLocaleTimeString()} to ${new Date(b.end).toLocaleTimeString()}, ${b.outcome}`}</span>
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function CostPanel({ state, initialSort = "usd" }: { state: FactoryState; initialSort?: CostSort }): JSX.Element {
  const [sort, setSort] = useState<CostSort>(initialSort);
  const c = costView(state, sort);
  return (
    <section class="view" aria-labelledby="cost-title">
      <header class="view__head">
        <h2 id="cost-title">Cost</h2>
        <SortSelect label="Sort by" value={sort} onChange={setSort} options={[["usd", "Most spent"], ["attempts", "Most attempts"], ["unit", "Unit"]]} />
      </header>
      <dl class="view-facts">
        <div><dt>Spent on this floor</dt><dd>{recordedMoney(c.totalUsd)}</dd></div>
        <div><dt>Cost per certified change</dt><dd>{c.costPerCertified === null ? "Not recorded yet" : money(c.costPerCertified)}</dd></div>
      </dl>
      {c.rows.length === 0 ? <Empty title="Nothing spent yet">Agent cost appears per unit as attempts finish.</Empty> : (
        <>
          <table class="detail-table">
            <thead><tr><th scope="col">Unit</th><th scope="col">Agent</th><th scope="col">Status</th><th scope="col">Attempts</th><th scope="col">Tokens</th><th scope="col">Spent</th></tr></thead>
            <tbody>
              {c.rows.map((r) => (
                <tr key={r.unitId}>
                  <td><Link class="mono" href={`/units/${encodeURIComponent(r.unitId)}`}>{r.unitId}</Link></td>
                  <td>{r.agent ?? "Not recorded yet"}</td>
                  <td>{STATE_WORD[r.state]}{r.certified ? (r.signed ? ", signed" : ", unsigned") : ""}</td>
                  <td>{r.attempts}</td>
                  <td>{r.tokens.toLocaleString()}</td>
                  <td>{spentText(r.usd, r.tokens) ?? "Not recorded yet"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {c.byAgent.length > 0 && (
            <table class="detail-table">
              <caption>By agent</caption>
              <thead><tr><th scope="col">Agent</th><th scope="col">Units</th><th scope="col">Spent</th></tr></thead>
              <tbody>{c.byAgent.map((a) => <tr key={a.agent}><td>{a.agent}</td><td>{a.units}</td><td>{recordedMoney(a.usd)}</td></tr>)}</tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

export function ThroughputPanel({ state }: { state: FactoryState }): JSX.Element {
  const t = throughputView(state);
  const h = (n: number): string => `${t.peak === 0 ? 0 : (n / t.peak) * 100}%`;
  return (
    <section class="view" aria-labelledby="throughput-title">
      <header class="view__head"><h2 id="throughput-title">Throughput</h2><p class="view__note">Certified, released and held per day, last seven days.</p></header>
      {t.days.length === 0 || t.empty ? <Empty title="Nothing certified this week">Certified, released and held changes appear here per day.</Empty> : (
        <>
          <ul class="legend" aria-hidden="true">
            <li><span class="legend__key bars__bar--certified" />Certified</li>
            <li><span class="legend__key bars__bar--released" />Released</li>
            <li><span class="legend__key bars__bar--held" />Held</li>
          </ul>
          <ol class="bars" aria-hidden="true">
            {t.days.map((d) => (
              <li key={d.endsAt} class="bars__day">
                <span class="bars__stack">
                  <span class="bars__bar bars__bar--certified" style={{ height: h(d.certified) }} />
                  <span class="bars__bar bars__bar--released" style={{ height: h(d.released) }} />
                  <span class="bars__bar bars__bar--held" style={{ height: h(d.held) }} />
                </span>
                <span class="bars__label">{new Date(d.endsAt).toLocaleDateString(undefined, { weekday: "short" })}</span>
              </li>
            ))}
          </ol>
          <table class="detail-table">
            <thead><tr><th scope="col">Day</th><th scope="col">Certified</th><th scope="col">Released</th><th scope="col">Held</th><th scope="col">Spent</th></tr></thead>
            <tbody>{t.days.map((d) => <tr key={d.endsAt}><td>{new Date(d.endsAt).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</td><td>{d.certified}</td><td>{d.released}</td><td>{d.held}</td><td>{recordedMoney(d.usd)}</td></tr>)}</tbody>
          </table>
        </>
      )}
    </section>
  );
}

function PolicyValue({ value }: { value: unknown }): JSX.Element {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return <dl class="policy">{Object.entries(value as Record<string, unknown>).map(([k, v]) => <div key={k}><dt class="mono">{k}</dt><dd><PolicyValue value={v} /></dd></div>)}</dl>;
  }
  if (Array.isArray(value) && value.some((v) => v !== null && typeof v === "object")) return <ol class="policy__list">{value.map((v, i) => <li key={i}><PolicyValue value={v} /></li>)}</ol>;
  if (Array.isArray(value)) return <span class="mono">{value.length === 0 ? "none" : value.join(", ")}</span>;
  return <span class="mono">{String(value)}</span>;
}

export function PolicyPanel({ initial, canConfigure = false }: { initial?: PolicyResult; /** The viewer may change it on Settings. */ canConfigure?: boolean }): JSX.Element {
  const [result, setResult] = useState<PolicyResult | null>(initial ?? null);
  useEffect(() => {
    if (!initial) void fetchPolicy().then(setResult);
  }, []);
  const head = <header class="view__head"><h2 id="policy-title">Policy</h2><p class="view__note">{canConfigure ? <>Read-only here. Change the agent, runner, inspector and checks on <Link href="/settings">Settings</Link>; each save is a new version, recorded with who made it.</> : "Read-only. Whoever sets policy changes it on Settings."}</p></header>;
  if (result === null) return <section class="view" aria-labelledby="policy-title" aria-busy="true">{head}<div class="board-skeleton" /></section>;
  if (result.kind !== "ok") return <section class="view" aria-labelledby="policy-title">{head}<p class="empty-note">{result.kind === "denied" ? "Hidden for your role." : `The policy could not load: ${result.detail}.`}</p></section>;
  const p = result.policy;
  if (p.status === "not_recorded") return <section class="view" aria-labelledby="policy-title">{head}<p class="empty-note">Not recorded yet.</p></section>;
  const short = (d: string | null): string => (d ? d.replace(/^sha256:/, "").slice(0, 12) : "not recorded");
  return (
    <section class="view" aria-labelledby="policy-title">
      {head}
      <dl class="view-facts">
        <div><dt>In force for</dt><dd class="mono">{p.run_id}</dd></div>
        <div><dt>Recorded digest</dt><dd class="mono">{short(p.run_digest)}</dd></div>
        <div><dt>Current digest</dt><dd class="mono">{short(p.current_digest)}</dd></div>
      </dl>
      {p.run_digest !== null && p.run_digest !== p.current_digest && <p class="notice notice--wait" role="status">The policy has changed since this run started. Below is the policy as it is now.</p>}
      {p.level === "summary" && <p class="view__note">Your role reads the limits, not the whole policy.</p>}
      <PolicyValue value={p.document} />
    </section>
  );
}
