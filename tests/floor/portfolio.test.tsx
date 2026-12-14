// W6-FLOOR-006: repository, team and portfolio scopes. Aggregates
// reconcile with each repository's own totals, and nothing identifies a
// unit, run or another team's project. design.md §13.3; FR-FLOOR-06.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { aggregateOf, resolveProjects, sumAggregates, type PortfolioView, type ProjectRef } from "../../cli/src/floor/portfolio.ts";
import { PortfolioBody } from "../../floor-client/src/components/PortfolioPage.tsx";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const W = { kind: "system" as const, component: "scheduler" };
const C = { kind: "system" as const, component: "certifier" };

function smallRepo(root: string): void {
  const runs = join(root, ".terafactory", "runtime", "runs");
  mkdirSync(runs, { recursive: true });
  const r = RunRegistry.create(join(runs, "RUN-PAY-1"), "tracker:jira:PAY-1", W, undefined, { runId: "RUN-PAY-1" });
  for (const to of ["planned", "building"] as const) r.transitionUnit("PAY-1", to, W);
  r.recordAttempt("PAY-1", { exitCode: 0, terminalState: "turn_complete", cost: { tokensIn: 1, tokensOut: 1, usd: 4 } }, { kind: "harness", component: "codex" });
  r.transitionUnit("PAY-1", "verifying", W);
  r.recordUnitEvent("PAY-1", "certify.decided", { verdict: "CERTIFIED", certificate_id: "cert-PAY-1", self_certified: false }, C);
  r.transitionUnit("PAY-1", "certified", C);
}

describe("portfolio scope", () => {
  let base: string;
  let projects: ProjectRef[];
  let floor: TestFloor;
  const members: { id: string; roles: Persona[]; teams?: string[] }[] = [
    { id: "mgr", roles: ["executive"], teams: ["payments"] },
    { id: "lead", roles: ["admin", "engineering_lead"], teams: ["payments", "growth"] },
    { id: "loner", roles: ["executive"] },
    { id: "req", roles: ["stakeholder"], teams: ["payments"] },
  ];

  before(async () => {
    base = mkdtempSync(join(tmpdir(), "tera-portfolio-"));
    for (const d of ["checkout", "billing", "growth-web", "empty"]) mkdirSync(join(base, d));
    seedSampleFloor(join(base, "checkout"));
    smallRepo(join(base, "billing"));
    seedSampleFloor(join(base, "growth-web"));
    projects = resolveProjects(join(base, "checkout"), [
      { id: "checkout", path: ".", team: "payments" },
      { id: "billing", path: "../billing", team: "payments" },
      { id: "growth-web", path: "../growth-web", team: "growth" },
      { id: "ledger", path: "../empty", team: "payments" },
    ]);
    floor = await startFloor(join(base, "checkout"), { provider: "local", membership: { source: "static", static: members } }, { projects });
  });
  after(async () => {
    await floor.close();
    rmSync(base, { recursive: true, force: true });
  });
  const portfolio = async (user: string): Promise<{ status: number; raw: string; view: PortfolioView }> => {
    await floor.signIn(user);
    const r = await floor.call("/api/portfolio");
    return { status: r.status, raw: r.body, view: JSON.parse(r.body) as PortfolioView };
  };

  it("shows a manager their team's projects only, with no unit, run or other team identifier", async () => {
    const { status, raw, view } = await portfolio("mgr");
    assert.equal(status, 200);
    assert.deepEqual(view.teams.map((t) => [t.team, t.projects.map((p) => p.project)]), [["payments", ["billing", "checkout", "ledger"]]]);
    for (const leak of ["growth", "KAN-", "ENG-", "GH-", "PAY-1", "RUN-", "cert-", "codex", "tracker:"]) assert.ok(!raw.includes(leak), `response mentions ${leak}`);
  });

  it("reconciles every project with its repository's own read model, and totals with the rows", async () => {
    const { view } = await portfolio("lead");
    const now = new Date();
    for (const team of view.teams) {
      for (const p of team.projects) {
        const ref = projects.find((x) => x.id === p.project)!;
        const own = aggregateOf(p.recorded ? loadFactoryEvents(ref.path) : [], now);
        assert.deepEqual({ ...p, project: undefined, recorded: undefined }, { ...own, project: undefined, recorded: undefined }, p.project);
        if (p.recorded) assert.equal(p.certified_today, projectFactoryState(loadFactoryEvents(ref.path), { now }).autonomy!.certified_today);
      }
      assert.deepEqual(team.totals, sumAggregates(team.projects));
    }
    assert.deepEqual(view.totals, sumAggregates(view.teams.map((t) => t.totals)));
    assert.deepEqual(view.repository, aggregateOf(loadFactoryEvents(join(base, "checkout")), now), "the repository scope is this floor's own repository");
    const payments = view.teams.find((t) => t.team === "payments")!;
    assert.equal(payments.totals.certified_total, payments.projects.reduce((n, p) => n + p.certified_total, 0));
    assert.equal(payments.projects.find((p) => p.project === "ledger")!.recorded, false, "a repository with nothing recorded counts as zeros, and says so");
    const weighted = payments.totals.certified_cost_usd / payments.totals.certified_total;
    assert.equal(payments.totals.cost_per_certified_change_usd, Math.round(weighted * 1e6) / 1e6, "a weighted mean, not a mean of means");
  });

  it("gives someone in no team nothing, and refuses a role that reads no aggregates", async () => {
    const loner = await portfolio("loner");
    assert.deepEqual(loner.view.teams, []);
    assert.equal(loner.view.totals.certified_total, 0);
    assert.equal((await portfolio("req")).status, 403);
  });

  it("renders team tables with totals and the empty state", () => {
    const view: PortfolioView = {
      repository: sumAggregates([]),
      teams: [{ team: "payments", projects: [{ project: "billing", recorded: true, ...sumAggregates([]) }], totals: sumAggregates([]) }],
      totals: sumAggregates([]),
    };
    const html = renderToString(<PortfolioBody portfolio={view} />);
    assert.match(html, /Team payments total/);
    assert.match(html, /Totals are the sums of the rows shown/);
    assert.match(renderToString(<PortfolioBody portfolio={{ repository: sumAggregates([]), teams: [], totals: sumAggregates([]) }} />), /No projects for your teams/);
  });
});
