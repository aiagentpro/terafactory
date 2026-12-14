// The team view (docs/design.md §13.7): what the team gets
// done together, per team, requester and agent and for the whole line: the
// tickets built, first-pass rate, cost per certified change, halts by whose
// fault, changes delivered, lead time, certified changes per week and how
// often a person stepped in, and the test-integrity findings that recur.
// Every number comes from /api/views/team.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchTeamView, type TeamView } from "../api.ts";
import { money } from "../board.ts";
import { percent } from "../views.ts";
import { Link } from "./Link.tsx";


const FINDING: Readonly<Record<TeamView["findings"][number]["kind"], string>> = {
  test_file_deleted: "Test file deleted",
  test_cases_removed: "Test cases removed",
  test_skipped: "Tests skipped",
};

type Numbers = TeamView["line"];

/** Hours as a person reads them: minutes under an hour, days past two. */
export function duration(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  return hours < 48 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} days`;
}

function Cells({ s }: { s: Numbers }): JSX.Element {
  return (
    <>
      <td>{s.tickets}</td>
      <td>{s.built}</td>
      <td>{s.first_pass_rate === null ? "None built" : percent(s.first_pass_rate)}</td>
      <td title={s.delivered_units.join(", ")}>{s.delivered}{s.delivered > s.certified_delivered ? ` (${s.delivered - s.certified_delivered} not certified)` : ""}</td>
      <td>{s.lead_time_hours === null ? "None delivered" : `${duration(s.lead_time_hours.median)} (90%: ${duration(s.lead_time_hours.p90)})`}</td>
      <td>{s.touches_per_certified_change === null ? "None certified" : s.touches_per_certified_change.toFixed(1)}</td>
      <td>{s.cost_per_certified_change_usd === null ? "None built" : money(s.cost_per_certified_change_usd)}</td>
      <td>{s.halts.agent}</td>
      <td>{s.halts.platform}</td>
    </>
  );
}

function Head({ first }: { first: string }): JSX.Element {
  return (
    <tr>
      <th scope="col">{first}</th><th scope="col">Tickets</th><th scope="col">Built</th><th scope="col">First pass</th>
      <th scope="col">Delivered</th><th scope="col">Lead time, median</th><th scope="col">Person steps per certified change</th>
      <th scope="col">Cost per certified change</th><th scope="col">Stops, agent</th><th scope="col">Stops, platform</th>
    </tr>
  );
}

export function TeamBody({ view, onWindow }: { view: TeamView; onWindow?: (days: 7 | 30 | null) => void }): JSX.Element {
  const l = view.line;
  return (
    <section class="view" aria-labelledby="team-title">
      <header class="view__head">
        <h1 id="team-title">Team</h1>
        <p class="view__note">What the team gets done together, to one standard whoever asks and whichever agent builds: how much reaches the default branch, how fast, how often first time, how often a person had to step in, at what cost, and the standards that keep failing.</p>
        {onWindow && (
          <label class="view-control">
            <span>Window</span>
            <select value={String(view.window_days ?? "all")} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; onWindow(v === "all" ? null : (Number(v) as 7 | 30)); }}>
              <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="all">All time</option>
            </select>
          </label>
        )}
      </header>
      <dl class="view-facts">
        <div><dt>Delivered</dt><dd>{l.delivered}{l.delivered > l.certified_delivered ? `, ${l.delivered - l.certified_delivered} not certified` : ""}</dd></div>
        <div><dt>Certified per week</dt><dd>{l.certified_per_week === null ? "Choose a window" : l.certified_per_week.toFixed(1)}</dd></div>
        <div><dt>Lead time, median</dt><dd>{l.lead_time_hours === null ? "None delivered" : duration(l.lead_time_hours.median)}</dd></div>
        <div><dt>Person steps per certified change</dt><dd>{l.touches_per_certified_change === null ? "None certified" : l.touches_per_certified_change.toFixed(1)}</dd></div>
        <div><dt>First pass</dt><dd>{l.first_pass_rate === null ? "None built" : percent(l.first_pass_rate)}</dd></div>
      </dl>
      {view.teams.length > 0 && (
        <table class="detail-table">
          <caption>Teams</caption>
          <thead><Head first="Team" /></thead>
          <tbody>{view.teams.map((t) => <tr key={t.team}><th scope="row">{t.team}</th><Cells s={t} /></tr>)}</tbody>
        </table>
      )}
      {view.requesters.length === 0 ? (
        <section class="empty"><h2>No tickets yet</h2><p>Requesters appear here once their tickets reach the factory.</p></section>
      ) : (
        <table class="detail-table">
          <caption>Requesters</caption>
          <thead><Head first="Requester" /></thead>
          <tbody>{view.requesters.map((r) => <tr key={r.requester ?? ""}><th scope="row">{r.requester ?? "Not recorded"}{r.teams.length > 0 ? ` (${r.teams.join(", ")})` : ""}</th><Cells s={r} /></tr>)}</tbody>
        </table>
      )}
      {view.agents.length > 0 && (
        <table class="detail-table">
          <caption>Agents: the same standard, whichever agent builds</caption>
          <thead><Head first="Agent" /></thead>
          <tbody>{view.agents.map((a) => <tr key={a.agent ?? ""}><th scope="row">{a.agent ?? "Not recorded"}</th><Cells s={a} /></tr>)}</tbody>
        </table>
      )}
      <h2>Recurring standards findings</h2>
      {view.findings.length === 0 ? <p class="empty-note">No test-integrity finding recurs across tickets.</p> : (
        <table class="detail-table">
          <thead><tr><th scope="col">Finding</th><th scope="col">Tickets</th></tr></thead>
          <tbody>{view.findings.map((f) => (
            <tr key={f.kind}>
              <th scope="row">{`${FINDING[f.kind]}, ${f.tickets.length} tickets`}</th>
              <td><ul>{f.tickets.map((t) => <li key={t.unit_id}><Link href={`/units/${encodeURIComponent(t.unit_id)}`}>{t.unit_id}</Link>{`${t.requester ? ` from ${t.requester}` : ""}: `}<span class="mono">{t.files.join(", ")}</span></li>)}</ul></td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

export function TeamPage(): JSX.Element {
  const [days, setDays] = useState<7 | 30 | null>(30);
  const [t, setT] = useState<Awaited<ReturnType<typeof fetchTeamView>> | null>(null);
  useEffect(() => {
    void fetchTeamView(days ?? undefined).then(setT);
  }, [days]);
  if (t === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the team view" />;
  if (t.kind !== "ok") return <p class="notice">{t.kind === "denied" ? "Your roles do not include the team view." : `The team view could not load: ${t.detail}.`}</p>;
  return <TeamBody view={t.data} onWindow={setDays} />;
}
