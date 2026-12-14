// The persona views (PRD §8.4, design.md §13.7, W7-PERSONA-001): one read
// model, a view per role. Each shows what its "must show" column lists and
// nothing the server withheld; fields a role may not read never arrive
// (server-side). The leads' view is the floor itself; each role's own
// home is .

import { OpenPr } from "./OpenPr.tsx";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { FactoryState, UnitSummary } from "../../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../../cli/src/types/generated/vocabulary.ts";
import type { Role } from "../../../cli/src/floor/roles.ts";
import {
  fetchAuditorView, fetchGit, fetchPortfolio, fetchQaView, fetchUnit,
  type AuditorView, type Me, type PortfolioView, type QaView, type SignOff, type UnitResult,
} from "../api.ts";
import { haltText, money, recoveryLabel, weekChangeText } from "../board.ts";
import { ActionButton, NOTHING_ALLOWED } from "./Controls.tsx";
import { ExportControl } from "./ExportControl.tsx";
import { AgentBadge, TicketKey } from "./Board.tsx";
import { Link } from "./Link.tsx";

/** Each role's home (ADR-078), in the order a person holding several sees them; the first is where they land. */
export const PERSONA_VIEWS: readonly (readonly [Persona, string, string])[] = [
  ["engineering_lead", "The line", "/"], ["delivery_lead", "Flow and stops", "/floor/andon"], ["product_owner", "Backlog", "/floor/backlog"],
  ["engineer", "My units", "/views/engineer"], ["qa", "Verification", "/views/qa"], ["reviewer", "Review", "/views/reviewer"],
  ["executive", "Delivery", "/views/executive"], ["auditor", "Signed history", "/history"], ["admin", "People", "/people"],
  ["stakeholder", "My requests", "/views/requests"],
];

/** Each view a person's roles give, once each (several roles share the floor). */
export function viewsFor(roles: readonly Role[]): readonly (readonly [Persona, string, string])[] {
  const views: (readonly [Persona, string, string])[] = [];
  for (const v of PERSONA_VIEWS) if (roles.includes(v[0]) && !views.some((w) => w[2] === v[2])) views.push(v);
  return views;
}

/** Where `/` takes someone: the first view their roles give, the floor for the leads. */
export function homeFor(roles: readonly Role[]): string {
  return viewsFor(roles)[0]?.[2] ?? "/";
}

// ---- Requester -------------------------------------------------------------

const STEPS: readonly (readonly [string, readonly UnitSummary["state"][]])[] = [
  ["Received", ["queued"]], ["Planned", ["planned"]], ["Built", ["building"]], ["Checking", ["verifying"]], ["Certified", ["certified", "releasing"]], ["Released", ["released"]],
];
const ORDER: readonly UnitSummary["state"][] = ["queued", "planned", "building", "verifying", "certified", "releasing", "released"];

/** Each station step as done, now or to do; a stopped unit is "now" where it stopped. */
export function stepsFor(u: UnitSummary): { readonly name: string; readonly status: "done" | "now" | "todo" }[] {
  const at = u.state === "halted" || u.state === "superseded" ? (u.halted_from ?? "queued") : u.state;
  const i = ORDER.indexOf(at);
  return STEPS.map(([name, states]) => {
    const j = Math.min(...states.map((s) => ORDER.indexOf(s)));
    const k = Math.max(...states.map((s) => ORDER.indexOf(s)));
    return { name, status: i > k || at === "released" ? "done" : i >= j ? "now" : "todo" };
  });
}

/** The plain next step for a requester (PRD §8.4): what happens, and whether they need to do anything. */
export function nextStep(u: UnitSummary): string {
  switch (u.state) {
    case "queued": return "It is waiting to be planned. The line picks it up on its next pass. Nothing for you to do.";
    case "planned": return "It is planned. An agent starts on it when a slot on the line is free.";
    case "building": return "An agent is building it. When it is done, the checks run.";
    case "verifying": return "The checks are running on the change. If they pass, it is signed and the link to its record appears here and on the ticket. Nothing for you to do.";
    case "certified": return "Every required check passed and the change is signed. It is released when your release policy allows.";
    case "releasing": return "It is being released.";
    case "released": return "It is live.";
    case "superseded": return u.merged && !u.merged.certified ? "It was merged outside the factory without a certificate, so it is on the default branch but not certified." : "A newer revision replaced this one.";
    case "halted":
      if (u.halt?.halt_code === "operator_stop") return "It was stopped. An operator can resume it.";
      return u.halt ? `It stopped: ${haltText(u.halt).toLowerCase()}. The operator can ${u.halt.recovery_actions.map(recoveryLabel).join(" or ").toLowerCase()}.` : "It stopped. The operator has been told.";
  }
}

// States a person can still stop (cli/src/services/control.ts STOPPABLE): certified work is done.
const STOPPABLE = new Set(["queued", "planned", "building", "verifying", "releasing"]);

/** `paused`: the floor feed is stale or reconnecting; Stop this ticket waits with the reason. */
export function RequesterView({ state, me, paused = false }: { state: FactoryState; me: Me; paused?: boolean }): JSX.Element {
  const units = Object.entries(state.units).sort(([, a], [, b]) => ((a.created_at ?? "") < (b.created_at ?? "") ? 1 : -1));
  const allowed = me.actions ?? NOTHING_ALLOWED;
  return (
    <section class="view persona persona--requester" aria-labelledby="req-title">
      <h1 id="req-title">What you asked for</h1>
      {units.length === 0 ? <section class="empty"><h2>Nothing you asked for is on the line yet</h2><p>When a ticket you filed is assigned to terafactory, it appears here with where it is and what happens next.</p></section> : units.map(([id, u]) => {
        const run = state.runs[u.run_id];
        return (
          <article key={id} class="ticket" aria-labelledby={`t-${id}`}>
            <span class="ticket__key"><TicketKey unitId={id} source={run?.source ?? null} url={run?.url} /></span>
            <h2 id={`t-${id}`}>{run?.title ?? id}</h2>
            <ol class="steps" aria-label="Where it is">
              {stepsFor(u).map((s) => (
                <li key={s.name} class={`step step--${s.status}`} aria-current={s.status === "now" ? "step" : undefined}>
                  <span class="step__dot" aria-hidden="true">{s.status === "done" ? "✓" : ""}</span>
                  <span>{s.name}</span>
                  <span class="visually-hidden">{s.status === "done" ? " (done)" : s.status === "now" ? (u.state === "halted" ? " (stopped here)" : " (now)") : ""}</span>
                </li>
              ))}
            </ol>
            <p class="next"><strong>What happens next. </strong>{nextStep(u)}</p>
            {u.pr?.number ? <p><OpenPr number={u.pr.number} url={u.pr.url} /></p> : null}
            {u.certificate_id && u.state !== "halted" ? <Link class="action__button" href={`/records/${encodeURIComponent(u.certificate_id)}`}>See the signed record</Link> : <span class="muted">The signed record appears here once it is certified.</span>}
            {allowed.stop_unit && STOPPABLE.has(u.state) && <ActionButton label="Stop this ticket" tone="stop" confirm={`Stop ${id} now`} request={{ kind: "stop", unit_id: id }} paused={paused} />}
          </article>
        );
      })}
    </section>
  );
}

// ---- Engineer --------------------------------------------------------------

export function EngineerView({ state }: { state: FactoryState }): JSX.Element {
  const [worktrees, setWorktrees] = useState<ReadonlyMap<string, string | null>>(new Map());
  useEffect(() => {
    void fetchGit().then((g) => {
      if (g.kind === "ok") setWorktrees(new Map(g.git.branches.filter((b) => b.unit_id).map((b) => [b.unit_id!, b.worktree ?? null])));
    });
  }, []);
  const units = Object.entries(state.units).filter(([, u]) => u.state !== "released" && u.state !== "superseded");
  return (
    <section class="view persona" aria-labelledby="eng-title">
      <h1 id="eng-title">Your units</h1>
      {units.length === 0 ? <section class="empty"><h2>Nothing assigned to you is on the line</h2><p>Units assigned to you in the tracker appear here with their failing checks, stops and worktree.</p></section> : (
        <table class="detail-table">
          <thead><tr><th scope="col">Unit</th><th scope="col">State</th><th scope="col">Failing checks</th><th scope="col">Stop</th><th scope="col">Worktree</th><th scope="col">Agent</th></tr></thead>
          <tbody>
            {units.map(([id, u]) => {
              const failing = Object.entries(u.gates ?? {}).filter(([, g]) => g.outcome === "FAIL" || g.outcome === "INCONCLUSIVE").map(([g, v]) => `${g} (${v.outcome === "FAIL" ? "failed" : "unclear"})`);
              return (
                <tr key={id}>
                  <td><Link class="mono" href={`/units/${encodeURIComponent(id)}`}>{id}</Link></td>
                  <td>{u.state === "halted" ? `Stopped in ${u.station}` : u.station}</td>
                  <td>{failing.length === 0 ? "None" : failing.join(", ")}</td>
                  <td>{u.halt ? `${haltText(u.halt)}. Recovery: ${u.halt.recovery_actions.map(recoveryLabel).join(" or ")}` : "None"}</td>
                  <td class="mono muted">{worktrees.get(id) ?? "no open worktree"}</td>
                  <td>{u.agent ? <span class="card__agent"><AgentBadge agent={u.agent} />{u.agent}</span> : "Not recorded yet"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p class="view__note">Open a unit for its transcript, the failing check's detail, the diff and its halt history.</p>
    </section>
  );
}

// ---- Reviewer --------------------------------------------------------------

const OUTCOME = { PASS: "✓ Passed", FAIL: "✕ Failed", INCONCLUSIVE: "? Unclear", NOT_RUN: "Not run" } as const;

export function ReviewerBody({ result }: { result: UnitResult }): JSX.Element {
  if (result.kind !== "ok") return <p class="notice">{result.kind === "denied" ? "Your roles do not include this revision." : result.kind === "missing" ? "There is no such unit on this floor." : `The revision could not load: ${result.detail}.`}</p>;
  const d = result.detail;
  const s = d.sections;
  const u = d.unit;
  const verdict = u.certificate_id && u.state !== "halted" ? "Certified" : u.state === "halted" ? "Stopped" : u.state === "verifying" ? "Testing" : u.station;
  return (
    <article class="persona review" aria-labelledby="rev-title">
      <header class="view__head">
        <h2 id="rev-title"><span class="mono">{d.unit_id}</span>{u.revision?.commit ? <span class="mono muted">{` at ${u.revision.commit.slice(0, 7)}`}</span> : null}</h2>
        <span class={`state state--${u.state}`}>{verdict}</span>
        {u.pr?.number ? <OpenPr number={u.pr.number} url={u.pr.url} /> : null}
      </header>
      <p class="view__note">This is the evidence behind the revision. The review itself happens on the pull request; nothing here approves or merges.</p>
      <div class="review__grid">
        <section aria-labelledby="rev-acs">
          <h3 id="rev-acs">Acceptance criteria</h3>
          {s.spec.status !== "available" ? <p class="empty-note">{s.spec.status === "withheld" ? "Hidden for your role." : "Not recorded yet."}</p> : (
            <table class="detail-table"><tbody>{(s.spec.criteria ?? []).map((c) => <tr key={c.ac_id}><td class="mono">{c.ac_id}</td><td>{c.priority}</td><td class="mono">{c.check}</td><td>{c.status === "covered" ? "Covered" : "Not assessed"}</td></tr>)}</tbody></table>
          )}
          <h3>Required checks, with evidence</h3>
          {s.gates.status !== "available" ? <p class="empty-note">{s.gates.status === "withheld" ? "Hidden for your role." : "Not recorded yet."}</p> : (
            <table class="detail-table"><tbody>{(s.gates.items ?? []).map((g) => <tr key={g.gate_id}><td>{g.gate_id}</td><td>{OUTCOME[g.outcome]}</td><td class="mono muted">{g.evidence_id ?? "Hidden for your role"}</td></tr>)}</tbody></table>
          )}
        </section>
        <section aria-labelledby="rev-diff">
          <h3 id="rev-diff">Diff</h3>
          {s.diff.status !== "available" ? <p class="empty-note">{s.diff.status === "withheld" ? "Hidden for your role." : "Not recorded yet."}</p> : (
            <>
              <table class="detail-table"><tbody>{(s.diff.files ?? []).map((f) => <tr key={f.path}><td class="mono">{f.path}</td><td>{`+${f.added ?? "?"}`}</td><td>{`-${f.removed ?? "?"}`}</td></tr>)}</tbody></table>
              <pre class="diff">{(s.diff.patch ?? "").split("\n").map((l, i) => <span key={i} class={l.startsWith("+") && !l.startsWith("+++") ? "diff__add" : l.startsWith("-") && !l.startsWith("---") ? "diff__del" : ""}>{`${l}\n`}</span>)}</pre>
            </>
          )}
        </section>
      </div>
    </article>
  );
}

export function ReviewerView({ state }: { state: FactoryState }): JSX.Element {
  const [unit, setUnit] = useState<string | null>(() => new URLSearchParams(window.location.search).get("unit"));
  const [result, setResult] = useState<UnitResult | null>(null);
  useEffect(() => {
    setResult(null);
    if (unit) void fetchUnit(unit).then(setResult);
  }, [unit]);
  const ids = Object.keys(state.units).sort();
  const pick = (id: string): void => {
    window.history.replaceState(null, "", `/views/reviewer?unit=${encodeURIComponent(id)}`);
    setUnit(id);
  };
  return (
    <section class="view persona" aria-labelledby="reviewer-title">
      <h1 id="reviewer-title">Review</h1>
      {ids.length === 0 ? <section class="empty"><h2>No revision to review</h2><p>Revisions you review appear here once your review is on record. The review adapter that records reviewers is not built yet, so a reviewer opens a revision from its link.</p></section> : (
        <label class="view-control"><span>Revision</span>
          <select value={unit ?? ""} onChange={(e) => pick((e.target as HTMLSelectElement).value)}>
            <option value="" disabled>Choose a unit</option>
            {ids.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
      )}
      {unit && (result === null ? <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the revision" /> : <ReviewerBody result={result} />)}
    </section>
  );
}

// ---- QA / validation lead --------------------------------------------------

/** Why a named test did not decide a criterion, in words. */
const CRITERION_DETAIL: Readonly<Record<string, string>> = {
  test_not_found: "Test not found", test_not_run: "Test did not run", report_missing: "No test report", report_unparseable: "Test report unreadable",
};

const SIGN_OFF: Readonly<Record<SignOff, string>> = {
  passed: "Every must-have passed", failed: "Held: a must-have failed", unclear: "Held: a result is unclear",
  waiting: "Waiting on a check", uncovered: "Uncovered: a must-have has no check", not_recorded: "Not recorded yet",
};

export function QaBody({ view, me }: { view: QaView; me: Me }): JSX.Element {
  const rows = view.units.flatMap((u) => u.rows.map((r) => ({ ...r, sign: SIGN_OFF[u.sign_off] })));
  const must = view.units.flatMap((u) => u.rows).filter((r) => r.priority === "must");
  const [unit, setUnit] = useState<string>(view.units[0]?.unit_id ?? "");
  const run = view.units.find((u) => u.unit_id === unit);
  return (
    <section class="view persona" aria-labelledby="qa-title">
      <header class="view__head"><h1 id="qa-title">Requirement to check to evidence</h1></header>
      <p class="view__note">Sign-off state is computed from the evidence; nothing here approves anything.</p>
      <dl class="view-facts">
        <div><dt>Units in scope</dt><dd>{view.units.length}</dd></div>
        <div><dt>Must-have criteria covered</dt><dd>{`${must.filter((r) => r.check !== "").length} of ${must.length}`}</dd></div>
        <div><dt>Results unclear</dt><dd>{rows.filter((r) => r.result === "INCONCLUSIVE").length}</dd></div>
        <div><dt>Ready for sign-off</dt><dd>{view.units.filter((u) => u.sign_off === "passed").length}</dd></div>
      </dl>
      {view.units.length === 0 ? <section class="empty"><h2>No unit maps to a check you own</h2><p>Units whose acceptance criteria map to your checks appear here, with each result and its evidence.</p></section> : (
        <>
          <div class="view__head">
            <label class="view-control"><span>Evidence pack for</span>
              <select value={unit} onChange={(e) => setUnit((e.target as HTMLSelectElement).value)}>
                {view.units.map((u) => <option key={u.unit_id} value={u.unit_id}>{u.unit_id}</option>)}
              </select>
            </label>
            {run && <QaExport me={me} unitId={run.unit_id} />}
          </div>
          <table class="detail-table">
            <thead><tr><th scope="col">Unit</th><th scope="col">Requirement</th><th scope="col">Priority</th><th scope="col">Check</th><th scope="col">Test</th><th scope="col">Result</th><th scope="col">Evidence</th><th scope="col">Sign-off state</th></tr></thead>
            <tbody>
              {view.units.flatMap((u) => (u.rows.length === 0 ? [<tr key={u.unit_id}><td class="mono">{u.unit_id}</td><td colSpan={6}>No acceptance criteria recorded</td><td>{SIGN_OFF[u.sign_off]}</td></tr>] : u.rows.map((r) => (
                <tr key={`${u.unit_id}-${r.ac_id}`}>
                  <td><Link class="mono" href={`/units/${encodeURIComponent(u.unit_id)}`}>{u.unit_id}</Link></td>
                  <td class="mono">{r.ac_id}{r.drafted_by && <span class="chip" title="The ticket stated no criteria; the inspector drafted this one for review">Drafted by inspector</span>}</td>
                  <td>{r.priority}</td>
                  <td class="mono">{r.check || "No check maps to it"}</td>
                  <td class="mono">{r.test ?? "Whole check"}</td>
                  <td>{r.result === null ? "Not recorded yet" : r.detail ? CRITERION_DETAIL[r.detail] : OUTCOME[r.result]}</td>
                  <td class="mono muted">{r.evidence_id ?? (r.result === null ? "None" : "Hidden for your role")}</td>
                  <td>{SIGN_OFF[u.sign_off]}</td>
                </tr>
              ))))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function QaExport({ me, unitId }: { me: Me; unitId: string }): JSX.Element | null {
  const [runId, setRunId] = useState<string | null>(null);
  useEffect(() => {
    void fetchUnit(unitId).then((r) => setRunId(r.kind === "ok" ? r.detail.run_id : null));
  }, [unitId]);
  return runId ? <ExportControl me={me} runId={runId} unitId={unitId} /> : null;
}

export function QaView({ me }: { me: Me }): JSX.Element {
  const [v, setV] = useState<Awaited<ReturnType<typeof fetchQaView>> | null>(null);
  useEffect(() => {
    void fetchQaView().then(setV);
  }, []);
  if (v === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading validation" />;
  if (v.kind !== "ok") return <p class="notice">{v.kind === "denied" ? "Your roles do not include any unit." : `Validation could not load: ${v.detail}.`}</p>;
  return <QaBody view={v.data} me={me} />;
}

// ---- Manager -----------------------------------------------------------------

// A control's coverage as the auditor reads it: evidence, never "compliant".
const CONTROL_WORD: Readonly<Record<AuditorView["controls"][number]["coverage"], string>> = { PROVEN: "Evidence complete", NOT_PROVEN: "Evidence missing", NOT_ASSESSED: "Not assessed", NOT_APPLICABLE: "Not applicable" };

/** "up from 48 last week", "down from 9 last week" or "same as last week". */
export function certifiedChange(thisWeek: number, lastWeek: number): string {
  return thisWeek === lastWeek ? "same as last week" : `${thisWeek > lastWeek ? "up" : "down"} from ${lastWeek} last week`;
}

export function ManagerBody({ state, portfolio }: { state: FactoryState; portfolio: PortfolioView | null }): JSX.Element {
  const days = state.throughput.daily ?? [];
  const week = days.reduce((n, d) => n + d.certified, 0);
  const peak = Math.max(1, ...days.map((d) => Math.max(d.certified, d.held)));
  const team = portfolio?.teams[0];
  const weekly = state.throughput.weekly;
  const costChange = weekly ? weekChangeText(weekly.current.cost_per_certified_change_usd, weekly.previous.cost_per_certified_change_usd) : null;
  return (
    <section class="view persona" aria-labelledby="mgr-title">
      <h1 id="mgr-title">What the factory delivered this week</h1>
      <p class="view__note">Numbers only: no transcripts and no individual units.</p>
      <dl class="view-facts">
        <div><dt>Certified, 7 days</dt><dd>{week}{weekly && <span class="metrics__delta">{certifiedChange(weekly.current.certified, weekly.previous.certified)}</span>}</dd></div>
        <div><dt>Cost per certified change</dt><dd>{state.throughput.cost_per_certified_change_usd > 0 ? money(state.throughput.cost_per_certified_change_usd) : "Not recorded yet"}{costChange && <span class="metrics__delta">{costChange}</span>}</dd></div>
        <div><dt>Escapes, 7 days</dt><dd>{portfolio ? portfolio.repository.escapes_7d : "Not recorded yet"}</dd></div>
        <div><dt>Backlog</dt><dd>{portfolio ? portfolio.repository.backlog : "Not recorded yet"}</dd></div>
      </dl>
      <section aria-labelledby="mgr-days">
        <h2 id="mgr-days">Certified and held per day</h2>
        <ul class="legend" aria-hidden="true"><li><span class="legend__key bars__bar--certified" />Certified</li><li><span class="legend__key bars__bar--held" />Held</li></ul>
        <ol class="bars" aria-hidden="true">
          {days.map((d) => (
            <li key={d.ends_at} class="bars__day">
              <span class="bars__stack"><span class="bars__bar bars__bar--certified" style={{ height: `${(d.certified / peak) * 100}%` }} /><span class="bars__bar bars__bar--held" style={{ height: `${(d.held / peak) * 100}%` }} /></span>
              <span class="bars__label">{new Date(d.ends_at).toLocaleDateString(undefined, { weekday: "short" })}</span>
            </li>
          ))}
        </ol>
        {/* Wrapped: a table cannot shrink to the 1px a visually hidden element needs, and would widen the page. */}
        <div class="visually-hidden"><table class="detail-table"><tbody>{days.map((d) => <tr key={d.ends_at}><td>{new Date(d.ends_at).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</td><td>{`${d.certified} certified`}</td><td>{`${d.held} held`}</td></tr>)}</tbody></table></div>
      </section>
      {team ? (
        <table class="detail-table">
          <caption>{`Team ${team.team}`}</caption>
          <thead><tr><th scope="col">Project</th><th scope="col">Certified, 7 days</th><th scope="col">Cost per certified change</th><th scope="col">Escapes</th><th scope="col">Backlog</th><th scope="col">Stopped</th></tr></thead>
          <tbody>
            {[...team.projects.map((p) => ({ name: p.project, a: p })), { name: `Team ${team.team}`, a: team.totals }].map(({ name, a }, i, all) => (
              <tr key={name} class={i === all.length - 1 ? "total" : ""}><th scope="row">{name}</th><td>{a.certified_daily.reduce((n, d) => n + d, 0)}</td><td>{a.cost_per_certified_change_usd === null ? "Not recorded yet" : money(a.cost_per_certified_change_usd)}</td><td>{a.escapes_7d}</td><td>{a.backlog}</td><td>{a.stopped}</td></tr>
            ))}
          </tbody>
        </table>
      ) : <p class="view__note">Team and portfolio numbers appear when floor.projects names your team's repositories.</p>}
    </section>
  );
}

export function ManagerView({ state }: { state: FactoryState }): JSX.Element {
  const [portfolio, setPortfolio] = useState<PortfolioView | null>(null);
  useEffect(() => {
    void fetchPortfolio().then((p) => setPortfolio(p.kind === "ok" ? p.portfolio : null));
  }, []);
  return <ManagerBody state={state} portfolio={portfolio} />;
}

// ---- Auditor -------------------------------------------------------------------

export function AuditorBody({ view }: { view: AuditorView }): JSX.Element {
  const Card = ({ ok, title, text }: { ok: boolean; title: string; text: string }): JSX.Element => (
    <div class={`audit-card audit-card--${ok ? "ok" : "broken"}`}>
      <span class="audit-card__mark" aria-hidden="true">{ok ? "✓" : "✕"}</span>
      <span><strong>{title}</strong><br /><span class="muted">{text}</span></span>
    </div>
  );
  const haltOk = view.halt_log.status === "ok" || view.halt_log.status === "no-chain";
  return (
    <section class="view persona" aria-labelledby="aud-title">
      <h1 id="aud-title">The record, and whether it holds</h1>
      <p class="view__note">Settled work only: runs that ended, or whose changes are all certified. There are no live controls on this view.</p>
      <div class="audit-cards">
        <Card ok={view.records.verified === view.records.total} title="Signed records" text={`${view.records.verified} of ${view.records.total} verify`} />
        <Card ok={view.runs.broken.length === 0} title="Run event logs" text={view.runs.broken.length === 0 ? `${view.runs.verified} of ${view.runs.total} chains intact` : `Breaks in ${view.runs.broken.join(", ")}`} />
        <Card ok={haltOk} title="Halt log" text={haltOk ? (view.halt_log.status === "no-chain" ? "No entries yet" : `${view.halt_log.entries} entries intact`) : `Breaks at ${view.halt_log.breaks.map((b) => `${b.file}: ${b.detail}`).join("; ")}`} />
      </div>
      {view.records.broken.length > 0 && <ul class="notice notice--stop">{view.records.broken.map((b) => <li key={b.record_id}><Link class="mono" href={`/records/${encodeURIComponent(b.record_id)}`}>{b.record_id}</Link>{`: ${b.reason}`}</li>)}</ul>}
      <div class="review__grid">
        <section aria-labelledby="aud-rel">
          <h2 id="aud-rel">Policy in force at release</h2>
          {view.releases.length === 0 ? <p class="empty-note">No release in an ended run yet.</p> : (
            <table class="detail-table"><tbody>{view.releases.map((r) => <tr key={r.unit_id}><td class="mono">{r.unit_id}</td><td>{r.released_at ? new Date(r.released_at).toLocaleString() : "Not recorded yet"}</td><td class="mono muted">{r.policy_digest ? r.policy_digest.replace(/^sha256:/, "").slice(0, 12) : "Not recorded yet"}</td><td>{r.certificate_id ? <Link class="mono" href={`/records/${encodeURIComponent(r.certificate_id)}`}>{r.certificate_id}</Link> : "No certificate"}</td></tr>)}</tbody></table>
          )}
        </section>
        {view.controls.length > 0 && (
          <section aria-labelledby="aud-controls">
            <h2 id="aud-controls">Controls, per certified revision</h2>
            <p class="muted">Evidence for each control a pack declares, as the signed record sealed it. It is evidence for an assessment, not a statement of compliance. What each control asks for, and what stays yours, is in the pack's guide: <span class="mono">docs/compliance/</span> in the terafactory package.</p>
            <table class="detail-table"><tbody>{view.controls.map((c) => (
              <tr key={`${c.certificate_id}-${c.control_id}`}>
                <td class="mono">{c.control_id}</td>
                <td>{CONTROL_WORD[c.coverage]}</td>
                <td class="mono">{c.unit_id}</td>
                <td class="mono muted">{c.commit.slice(0, 12)}</td>
                <td><Link class="mono" href={`/records/${encodeURIComponent(c.certificate_id)}`}>{c.signed ? "signed" : "unsigned"}</Link></td>
                <td>{c.not_applicable ? `Not required: ${c.not_applicable}` : c.gaps.length > 0 ? c.gaps.join("; ") : c.proven_by.join("; ")}</td>
              </tr>
            ))}</tbody></table>
          </section>
        )}
        {view.security_exceptions.length > 0 && (
          <section aria-labelledby="aud-security">
            <h2 id="aud-security">Security findings let stand</h2>
            <p class="muted">Each finding a person let stand on a certified change, with who and why, as its record sealed it.</p>
            <table class="detail-table"><tbody>{view.security_exceptions.map((e) => (
              <tr key={`${e.certificate_id}-${e.gate_id}-${e.rule}-${e.file}`}>
                <td class="mono">{e.unit_id}</td>
                <td class="mono">{`${e.rule} in ${e.file}`}</td>
                <td>{`${e.by}: ${e.reason}`}</td>
                <td><Link class="mono" href={`/records/${encodeURIComponent(e.certificate_id)}`}>{e.certificate_id}</Link></td>
              </tr>
            ))}</tbody></table>
          </section>
        )}
        <section aria-labelledby="aud-time">
          <h2 id="aud-time">Timeline of typed decisions</h2>
          {view.decisions.length === 0 ? <p class="empty-note">No decision in an ended run yet.</p> : (
            <ol class="timeline-list">{view.decisions.map((d, i) => <li key={`${d.at}-${i}`}><span class="muted">{new Date(d.at).toLocaleString()}</span><span class="mono">{d.type}</span><span>{d.text}</span><span class="muted">{d.actor}</span></li>)}</ol>
          )}
        </section>
      </div>
    </section>
  );
}

export function AuditorViewPage(): JSX.Element {
  const [v, setV] = useState<Awaited<ReturnType<typeof fetchAuditorView>> | null>(null);
  useEffect(() => {
    void fetchAuditorView().then(setV);
  }, []);
  if (v === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the audit view" />;
  if (v.kind !== "ok") return <p class="notice">{`The audit view could not load: ${v.detail}.`}</p>;
  return <AuditorBody view={v.data} />;
}
