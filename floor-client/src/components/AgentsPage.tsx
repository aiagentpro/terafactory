// The Agents view (ADR-061; canvas
// "Agents"): which agent gets which kind of work and what each certified
// change costs, from the same outcome telemetry routing reads, the
// cell routing prefers now, cost per certified change by day with the day
// harness: auto was first used, and the routing decisions with every input.
// Every number comes from /api/views/agents; nothing is estimated here.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { FactoryState } from "../../../cli/src/types/generated/factory-state.ts";
import { fetchAgentsView, type AgentsView } from "../api.ts";
import { money, recordedMoney, weekChangeText } from "../board.ts";
import { percent } from "../views.ts";
import { AgentBadge } from "./Board.tsx";

type Stat = AgentsView["statistics"][number];

/** Minutes as a person reads them: "under a minute", "12 min", "1 h 5 min". */
function minutesText(m: number): string {
  if (m < 1) return "under a minute";
  const whole = Math.round(m);
  return whole < 60 ? `${whole} min` : `${Math.floor(whole / 60)} h${whole % 60 > 0 ? ` ${whole % 60} min` : ""}`;
}

/** Certified work first, then its cost and time; a first-attempt rate only once there are enough tickets to mean something. */
function Cell({ stat, routed, needed, minSamples }: { stat: Stat | undefined; routed: boolean; needed?: number | undefined; minSamples: number }): JSX.Element {
  const cls = `agents__cell${stat ? "" : " agents__cell--empty"}${routed ? " agents__cell--routed" : ""}`;
  return (
    <span class={cls}>
      {routed && <span class="agents__routed">Routed here</span>}
      {needed !== undefined && needed > 0 && <span class="agents__needed">{`Needs ${needed} more ${needed === 1 ? "unit" : "units"}`}</span>}
      {stat
        ? <>
          <strong>{stat.sample_size === 0 ? "None built" : `Certified ${stat.certified} of ${stat.sample_size}`}</strong>
          {stat.sample_size > 0 && <span class="muted" {...(stat.usd_source === null && stat.certified > 0 ? { title: "Set factory.rate_card in agentic.config.yaml to price tokens this agent reports without dollars" } : {})}>{stat.cost_per_certified_usd === null ? "None certified yet" : stat.usd_source === null ? "Cost not reported: set a rate card" : `${money(stat.cost_per_certified_usd)} per certified change${stat.usd_source === "rate_card" ? ", priced" : ""}`}</span>}
          {stat.median_minutes_to_certified !== null && <span class="muted">{`${minutesText(stat.median_minutes_to_certified)} median per certified change`}</span>}
          {stat.sample_size >= minSamples && <span class="muted">{`First attempt: ${percent(stat.first_pass_rate)}`}</span>}
          {stat.platform_halts > 0 && <span class="muted">{`${stat.platform_halts} stopped by the platform, not counted`}</span>}
        </>
        : "Not recorded yet"}
    </span>
  );
}

/** The agent a record key names: the part before its model and effort (routing/candidate.ts). */
const agentOfKey = (key: string): string => key.split(/[@:]/)[0]!;

// Chart geometry: a fixed viewBox the SVG scales to the panel.
const CHART_W = 600;
const CHART_H = 140;
const PAD = 16;

function CostChart({ view }: { view: AgentsView }): JSX.Element {
  const points = view.daily.filter((d) => d.cost_per_certified_usd !== null);
  if (points.length === 0) return <p class="empty-note">Not recorded yet.</p>;
  if (points.length === 1) return <p class="muted agents__oneday">{`The daily chart starts with a second day of certified changes. So far: ${points[0]!.day}, ${money(points[0]!.cost_per_certified_usd!)}.`}</p>;
  const days = view.daily.map((d) => d.day);
  const max = Math.max(...points.map((p) => p.cost_per_certified_usd!));
  const x = (day: string): number => PAD + (days.length === 1 ? 0 : (days.indexOf(day) / (days.length - 1)) * (CHART_W - 2 * PAD));
  const y = (usd: number): number => CHART_H - PAD - (max === 0 ? 0 : (usd / max) * (CHART_H - 2 * PAD));
  const autoDay = view.routing.since?.slice(0, 10) ?? null;
  const autoX = autoDay === null ? null : days.includes(autoDay) ? x(autoDay) : autoDay < days[0]! ? PAD : null;
  return (
    <svg class="agents__chart" viewBox={`0 0 ${CHART_W} ${CHART_H}`} role="img" aria-label={`Cost per certified change by day, ${points.map((p) => `${p.day} ${money(p.cost_per_certified_usd!)}`).join(", ")}${autoDay ? `; harness: auto on from ${autoDay}` : ""}`}>
      <polyline points={points.map((p) => `${x(p.day).toFixed(1)},${y(p.cost_per_certified_usd!).toFixed(1)}`).join(" ")} />
      {autoX !== null && <><line class="agents__auto" x1={autoX} x2={autoX} y1={PAD / 2} y2={CHART_H - PAD / 2} /><text x={autoX + 4} y={PAD}>harness: auto on</text></>}
    </svg>
  );
}

function Decision({ d }: { d: AgentsView["decisions"][number] }): JSX.Element {
  return (
    <>
      <p><strong class="mono">{d.ticket}</strong>{` · ${d.class} · `}<span class="card__agent"><AgentBadge agent={d.choice} />{d.candidate ?? d.choice}</span></p>
      <p class="muted">{d.reason}</p>
      <table class="detail-table">
        <thead><tr><th scope="col">Candidate</th><th scope="col">Certified</th><th scope="col">Attempts</th><th scope="col">Cost per change</th><th scope="col">Score</th></tr></thead>
        <tbody>{d.candidates.map((a) => {
          const s = d.scores[a]!;
          return <tr key={a}><td>{a}{a === (d.candidate ?? d.choice) ? " (chosen)" : ""}</td><td>{percent(s.pass_rate)}</td><td>{s.mean_attempts.toFixed(1)}</td><td>{recordedMoney(s.cost_per_certified_usd)}</td><td class="mono">{s.score}</td></tr>;
        })}</tbody>
      </table>
      <p class="muted">{`Rule: ${d.exploration ? `until each candidate has worked enough of ${d.class}, they take turns in policy order` : `candidates in policy order; an agent that reliably certifies ${d.class} ranks cheapest first${d.tie_broken_by_policy_order ? "; policy order broke a tie" : ""}`}. Telemetry ${d.telemetry_window.since.slice(0, 10)} to ${d.telemetry_window.until.slice(0, 10)}.`}</p>
    </>
  );
}

export function AgentsBody({ state, view }: { state: FactoryState; view: AgentsView }): JSX.Element {
  // One row per agent, whatever model it ran; its models are listed beneath. An agent that only inspected has a row too.
  const agents = [...new Set([...view.by_agent.overall.map((s) => s.agent as string), ...view.inspections.map((i) => i.agent)])].sort();
  const models = (agent: string): readonly Stat[] => view.overall.filter((s) => s.agent === agent);
  const modelName = (s: Stat): string => (s.candidate === s.agent ? "model not recorded" : s.candidate.slice(s.agent.length).replace(/^@/, ""));
  const inspected = (agent: string): JSX.Element | string => {
    const i = view.inspections.find((x) => x.agent === agent);
    if (!i) return "—";
    // What its proofs cost the line, beside what they caught: undecided units and builder attempts are the inspector's own misses (QA 2026-10-16).
    return (
      <span class="agents__cell">
        <strong>{`${i.inspected} inspected`}</strong>
        {i.caught > 0 && <span>{`Caught ${i.caught} before merge`}</span>}
        <span class="muted">{`${i.written} with written proofs`}</span>
        {i.undecided > 0 && <span class="muted">{`Proofs undecided on ${i.undecided} ${i.undecided === 1 ? "unit" : "units"}`}</span>}
        {i.builder_attempts > 0 && <span class="muted">{`Cost the builder ${i.builder_attempts} ${i.builder_attempts === 1 ? "attempt" : "attempts"}`}</span>}
        {i.cost_usd !== null && <span class="muted">{`${money(i.cost_usd)} inspecting`}</span>}
      </span>
    );
  };
  // Routing chooses a record; its agent's row carries the outline, and the units its records still need.
  const routedTo = (kind: string): string | undefined => (view.routing.preferred[kind] === undefined ? undefined : agentOfKey(view.routing.preferred[kind]!));
  const neededBy = (kind: string, agent: string): number => Object.entries(view.routing.samples_needed[kind] ?? {}).filter(([key]) => agentOfKey(key) === agent).reduce((sum, [, n]) => sum + n, 0);
  const minSamples = view.routing.min_samples;
  // With one kind of work its column is the all-work column: shown once, not twice.
  const oneKind = view.kinds.length === 1;
  // Said once under the agent, not in every cell that has too few tickets for a first-attempt rate.
  const unrated = (agent: string): boolean => [...view.by_agent.overall, ...view.by_agent.statistics].some((s) => s.agent === agent && s.sample_size > 0 && s.sample_size < minSamples);
  const cost = state.throughput.cost_per_certified_change_usd;
  const week = state.throughput.weekly;
  const change = weekChangeText(week?.current.cost_per_certified_change_usd ?? null, week?.previous.cost_per_certified_change_usd ?? null);
  const [latest, ...earlier] = view.decisions;
  return (
    <section class="agents" aria-labelledby="agents-title">
      <div class="agents__top">
        <div class="agents__intro">
          <h1 id="agents-title">Which agent gets which work, and what it costs</h1>
          <p>{`Measured on what actually got certified in this repository from ${view.window.since.slice(0, 10)} to ${view.window.until.slice(0, 10)}: certified changes, and what each cost in money and time, per agent and kind of work. Routing reads the same numbers.`}</p>
        </div>
        <section class="agents__cost" aria-label="Cost per certified change">
          <span class="muted">Cost per certified change</span>
          <span class={`agents__big${cost > 0 ? "" : " agents__big--none"}`}>{cost > 0 ? money(cost) : "Not recorded yet"}</span>
          <span class="muted">{cost > 0 ? change ?? "Week-over-week change appears once two weeks have certified changes." : "The daily chart starts with the first certified change."}</span>
          {cost > 0 && <CostChart view={view} />}
        </section>
      </div>
      {view.limited.length > 0 && (
        <p class="notice" role="status">{`At their usage limit: ${view.limited.map((l) => `${l.agent} until ${new Date(l.until).toLocaleString()}`).join(", ")}. Their tickets go to the next ready agent policy names (factory.fallback) until then.`}</p>
      )}
      <div class="agents__grid">
        <section class="agents__panel" aria-labelledby="kind-title">
          <header class="agents__panel-head">
            <h2 id="kind-title">Record by kind of work</h2>
            <span class="muted">{`Tickets each agent built, how many were certified, and their cost and time per certified change. A first-attempt rate shows from ${minSamples} tickets; an attempt the inspector's revised proofs caused does not count against the builder. Inspected: the checks each agent ran on another's work, the units its proofs sent back before merge, which is the system working, and what its proofs cost: units they left undecided, attempts they cost the builder, and dollars.${view.routing.on ? ` The outlined cell is where routing sends that kind of work now.${Object.keys(view.routing.samples_needed).length > 0 ? " Where agents still need units, they take turns until each has a record." : ""}` : " Routing is off: this project runs one fixed agent."}`}</span>
          </header>
          {agents.length === 0 ? <p class="empty-note">Not recorded yet: no agent has worked a unit in this window.</p> : (
            <table class="agents__table">
              <thead><tr><th scope="col">Agent</th>{!oneKind && <th scope="col">Built, all work</th>}{view.kinds.map((k) => <th key={k} scope="col">{oneKind ? `Built, all work (${k})` : k}</th>)}<th scope="col">Inspected</th></tr></thead>
              <tbody>
                {agents.map((agent) => (
                  <tr key={agent}>
                    <th scope="row">
                      <span class="agents__who"><AgentBadge agent={agent} size={28} /><span><strong>{agent}</strong>{(state.agents?.[agent]?.units_working ?? 0) > 0 && <span class="muted">{`${state.agents?.[agent]?.units_working} working`}</span>}</span></span>
                      {unrated(agent) && <span class="muted agents__unrated">{`Too few tickets for a first-attempt rate yet (it shows from ${minSamples})`}</span>}
                      {models(agent).length > 0 && <ul class="agents__models">{models(agent).map((m) => <li key={m.candidate}><span class="mono">{modelName(m)}</span><span class="muted">{` certified ${m.certified} of ${m.sample_size}`}</span></li>)}</ul>}
                    </th>
                    {!oneKind && <td data-label="Built, all work"><Cell stat={view.by_agent.overall.find((s) => s.agent === agent)} routed={false} minSamples={minSamples} /></td>}
                    {view.kinds.map((k) => <td key={k} data-label={oneKind ? `Built, all work (${k})` : k}><Cell stat={view.by_agent.statistics.find((s) => s.agent === agent && s.ticket_class === k)} routed={routedTo(k) === agent} needed={neededBy(k, agent)} minSamples={minSamples} /></td>)}
                    <td data-label="Inspected">{inspected(agent)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p class="agents__note">These numbers stay in your repository. Sharing them, without code or prompts, with the shared benchmark is opt-in under telemetry in agentic.config.yaml, reviewed like any policy change. It is not a switch on this page.</p>
        </section>
        <section class="agents__panel" aria-labelledby="routing-title">
          <h2 id="routing-title">Latest routing decision</h2>
          {latest ? <Decision d={latest} /> : <p class="empty-note">Not recorded yet.</p>}
          {earlier.length > 0 && <>
            <h3>Earlier decisions</h3>
            <ul class="agents__decisions">{earlier.map((d) => <li key={`${d.run_id}-${d.ts}`}><span class="mono">{d.ticket}</span>{` ${d.class} → ${d.choice}. `}<span class="muted">{d.reason}</span></li>)}</ul>
          </>}
          {!latest && <p class="muted">With harness: auto, each ticket's choice of agent is recorded as a routing.decided event with every input it used: the policy rule, and each agent's record on that kind of work. The same inputs always give the same choice.</p>}
        </section>
      </div>
    </section>
  );
}

export function AgentsPage({ state }: { state: FactoryState }): JSX.Element {
  const [view, setView] = useState<Awaited<ReturnType<typeof fetchAgentsView>> | null>(null);
  useEffect(() => {
    void fetchAgentsView().then(setView);
  }, []);
  if (view === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading agents" />;
  if (view.kind === "denied") return <p class="empty-note">Hidden for your role.</p>;
  if (view.kind !== "ok") return <p class="notice">{`The Agents view could not load: ${view.detail}.`}</p>;
  return <AgentsBody state={state} view={view.data} />;
}
