// Repository, team and portfolio scopes (W6-FLOOR-006, design.md §13.3,
// FR-FLOOR-06). Each project is a repository with its own event log; this
// folds each one with the same read model and rolls the numbers up by team
// and across the viewer's teams. Only aggregates leave: no unit, run,
// ticket or person identifier, and nothing at all from a team the viewer
// is not a member of. Totals are sums of the per-project figures, so they
// reconcile by construction.

import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { anyRoleGrants } from "./authz.ts";
import type { Identity } from "./auth.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";

export interface ProjectRef {
  readonly id: string;
  /** Absolute repository root. */
  readonly path: string;
  readonly team: string;
}

/** Seven 24-hour windows, as the throughput view (read model `throughput.daily`). */
const DAYS = 7;
const DAY_MS = 86_400_000;

export interface Aggregate {
  readonly active: number;
  readonly stopped: number;
  readonly backlog: number;
  readonly certified_today: number;
  readonly held_today: number;
  readonly released_today: number;
  /** Released changes rolled back in the last seven days. */
  readonly escapes_7d: number;
  readonly certified_total: number;
  /** Agent cost of every certified change, so cost per certified change rolls up as a weighted mean. */
  readonly certified_cost_usd: number;
  readonly cost_per_certified_change_usd: number | null;
  /** Certified per day, oldest first. */
  readonly certified_daily: readonly number[];
}

export interface PortfolioView {
  /** This floor's own repository, the repository scope, whatever teams say. */
  readonly repository: Aggregate;
  readonly teams: readonly {
    readonly team: string;
    readonly projects: readonly ({ readonly project: string; readonly recorded: boolean } & Aggregate)[];
    readonly totals: Aggregate;
  }[];
  readonly totals: Aggregate;
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

export function aggregateOf(events: readonly EventEnvelope[], now: Date): Aggregate {
  const s = projectFactoryState(events, { now });
  const units = Object.values(s.units);
  // A unit's latest decision is its verdict, as the read model's own cost per certified change counts it.
  const verdict = new Map<string, string>();
  for (const e of events) if (e.type === "certify.decided" && e.unit_id) verdict.set(e.unit_id, (e.payload as { verdict: string }).verdict);
  const certified = [...verdict].filter(([, v]) => v === "CERTIFIED").map(([id]) => s.units[id]).filter((u) => u !== undefined);
  const certifiedCost = round6(certified.reduce((sum, u) => sum + (u!.cost?.usd ?? 0), 0));
  const escapes = events.filter((e) => e.type === "release.rolled_back" && now.getTime() - Date.parse(e.ts) < DAYS * DAY_MS && Date.parse(e.ts) <= now.getTime()).length;
  return {
    active: units.filter((u) => !["halted", "released", "superseded", "queued"].includes(u.state)).length,
    stopped: units.filter((u) => u.state === "halted").length,
    backlog: units.filter((u) => u.state === "queued").length,
    certified_today: s.autonomy?.certified_today ?? 0,
    held_today: s.autonomy?.held_today ?? 0,
    released_today: s.throughput.released_per_day,
    escapes_7d: escapes,
    certified_total: certified.length,
    certified_cost_usd: certifiedCost,
    cost_per_certified_change_usd: certified.length === 0 ? null : round6(certifiedCost / certified.length),
    certified_daily: (s.throughput.daily ?? []).map((d) => d.certified),
  };
}

export function sumAggregates(list: readonly Aggregate[]): Aggregate {
  const sum = (k: keyof Aggregate): number => list.reduce((n, a) => n + (a[k] as number), 0);
  const certified = sum("certified_total");
  const cost = round6(sum("certified_cost_usd"));
  return {
    active: sum("active"), stopped: sum("stopped"), backlog: sum("backlog"),
    certified_today: sum("certified_today"), held_today: sum("held_today"), released_today: sum("released_today"), escapes_7d: sum("escapes_7d"),
    certified_total: certified, certified_cost_usd: cost, cost_per_certified_change_usd: certified === 0 ? null : round6(cost / certified),
    certified_daily: Array.from({ length: DAYS }, (_, i) => list.reduce((n, a) => n + (a.certified_daily[i] ?? 0), 0)),
  };
}

/** Whether the viewer's roles may read aggregate numbers at all (the matrix's all_active_units row, aggregate subject). */
export function portfolioVisible(who: Pick<Identity, "roles">): boolean {
  return anyRoleGrants("all_active_units", who.roles, { aggregate: true });
}

/** A project every signed-in person may open: a Team Server project with no team. */
export const OPEN_TEAM = "*";

/** The viewer's teams' projects, rolled up; undefined when their roles read no aggregates. */
export function portfolioView(consumerRoot: string, projects: readonly ProjectRef[], who: Pick<Identity, "roles" | "teams">, now: Date, load: (root: string) => readonly EventEnvelope[] = loadFactoryEvents): PortfolioView | undefined {
  if (!portfolioVisible(who)) return undefined;
  const mine = new Set(who.teams ?? []);
  const teams = [...new Set(projects.filter((p) => mine.has(p.team) || p.team === OPEN_TEAM).map((p) => p.team))].sort();
  const byTeam = teams.map((team) => {
    const rows = projects.filter((p) => p.team === team).sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => {
      // A project whose repository has no runtime yet has nothing recorded; it counts as zeros, and says so.
      const recorded = existsSync(join(p.path, ".terafactory", "runtime"));
      return { project: p.id, recorded, ...aggregateOf(recorded ? load(p.path) : [], now) };
    });
    return { team, projects: rows, totals: sumAggregates(rows) };
  });
  return { repository: aggregateOf(load(consumerRoot), now), teams: byTeam, totals: sumAggregates(byTeam.map((t) => t.totals)) };
}

/** The configured projects with their paths resolved against the floor's own repository. */
export function resolveProjects(consumerRoot: string, projects: readonly { readonly id: string; readonly path: string; readonly team: string }[] | undefined): ProjectRef[] {
  return (projects ?? []).map((p) => ({ id: p.id, team: p.team, path: resolve(consumerRoot, p.path) }));
}
