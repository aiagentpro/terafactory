// Team and portfolio scopes (docs/design.md §13.3, FR-FLOOR-06): the
// viewer's teams' repositories, one row each, totals per team and across
// them. Numbers only; totals are the sums of the rows shown.

import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchPortfolio, type Aggregate, type PortfolioView } from "../api.ts";
import { money } from "../board.ts";

function Cells({ a }: { a: Aggregate }): JSX.Element {
  return (
    <>
      <td>{a.active}</td>
      <td>{a.stopped}</td>
      <td>{a.backlog}</td>
      <td>{a.certified_today}</td>
      <td>{a.held_today}</td>
      <td>{a.escapes_7d}</td>
      <td>{a.cost_per_certified_change_usd === null ? "Not recorded yet" : money(a.cost_per_certified_change_usd)}</td>
      <td>{a.certified_daily.reduce((n, d) => n + d, 0)}</td>
    </>
  );
}

const HEAD = (
  <tr>
    <th scope="col">Project</th><th scope="col">In progress</th><th scope="col">Stopped</th><th scope="col">Backlog</th>
    <th scope="col">Certified today</th><th scope="col">Held today</th><th scope="col">Escapes, 7 days</th>
    <th scope="col">Cost per certified change</th><th scope="col">Certified, 7 days</th>
  </tr>
);

export function PortfolioBody({ portfolio }: { portfolio: PortfolioView }): JSX.Element {
  return (
    <section class="view" aria-labelledby="portfolio-title">
      <header class="view__head">
        <h1 id="portfolio-title">Portfolio</h1>
        <p class="view__note">Your teams' projects. Totals are the sums of the rows shown.</p>
      </header>
      <table class="detail-table">
        <caption>This repository</caption>
        <thead>{HEAD}</thead>
        <tbody><tr><th scope="row">This floor</th><Cells a={portfolio.repository} /></tr></tbody>
      </table>
      {portfolio.teams.length === 0 ? (
        <section class="empty"><h2>No projects for your teams</h2><p>Projects appear here when floor.projects in agentic.config.yaml names a repository owned by one of your teams.</p></section>
      ) : (
        <>
          {portfolio.teams.map((t) => (
            <table key={t.team} class="detail-table">
              <caption>{`Team ${t.team}`}</caption>
              <thead>{HEAD}</thead>
              <tbody>
                {t.projects.map((p) => <tr key={p.project}><th scope="row">{p.project}{p.recorded ? "" : " (nothing recorded yet)"}</th><Cells a={p} /></tr>)}
                <tr class="total"><th scope="row">{`Team ${t.team} total`}</th><Cells a={t.totals} /></tr>
              </tbody>
            </table>
          ))}
          {portfolio.teams.length > 1 && (
            <table class="detail-table">
              <caption>All your teams</caption>
              <thead>{HEAD}</thead>
              <tbody><tr class="total"><th scope="row">Portfolio total</th><Cells a={portfolio.totals} /></tr></tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

export function PortfolioPage(): JSX.Element {
  const [p, setP] = useState<Awaited<ReturnType<typeof fetchPortfolio>> | null>(null);
  useEffect(() => {
    void fetchPortfolio().then(setP);
  }, []);
  if (p === null) return <div class="board-skeleton" role="status" aria-busy="true" aria-label="Loading the portfolio" />;
  if (p.kind !== "ok") return <p class="notice">{p.kind === "denied" ? "Your roles do not include aggregate numbers." : `The portfolio could not load: ${p.detail}.`}</p>;
  return <PortfolioBody portfolio={p.portfolio} />;
}
