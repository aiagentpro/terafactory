// The team view (FR-FLOOR-01, W6/W7, design.md §13.7):
// what the team gets done together. Per requester, per team where static
// membership declares one, per agent and for the whole line: the tickets
// built, how many certified on their first attempt, what each certified
// change cost, the HALTs by whose fault they were, and the team's
// productivity: changes delivered to the default branch, lead time from
// ticket to merge, certified changes per week, and how often a person had to
// step in per certified change. Plus the test-integrity findings that recur
// across tickets. Everything is folded from the event log and the evidence
// store; the route reads it only with the team_view grant.

import type { Role } from "./roles.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { weakens, TEST_INTEGRITY_GATE, type IntegrityFinding } from "../loop/test-integrity.ts";
import { haltClassOf, type HaltClass } from "../routing/halt-class.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState, UnitSummary } from "../types/generated/factory-state.ts";
import type { MemberRow } from "./auth.ts";
import { anyRoleGrants } from "./authz.ts";
import { isMe } from "./relationships.ts";

// A finding on one ticket is that ticket's; on two it is a standard the team keeps missing.
export const RECURRING_MIN_TICKETS = 2;

export type WeakeningKind = Exclude<IntegrityFinding, { kind: "removed_with_code" | "explained" | "test_cases_rewritten" }>["kind"];

// A person's step on one ticket after sending it: what the factory could not do alone.
const TOUCH_ACTIONS: ReadonlySet<string> = new Set(["stop_unit", "recover", "clarify", "answer", "grant_exception", "give_back", "file_fix", "sign_control"]);
// The host's own automation merging names an app (`app/github-actions`): not a person's step.
const AUTOMATION = /^app\//;
const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

export interface LeadTime {
  readonly median: number;
  readonly p90: number;
}

export interface TeamStats {
  /** Tickets (units) asked for. */
  readonly tickets: number;
  /** Tickets whose latest certify decision is CERTIFIED. */
  readonly built: number;
  /** Built on the first attempt, over built; null when none was built. */
  readonly first_pass_rate: number | null;
  /** Agent cost of the built tickets over their count; null when none was built. */
  readonly cost_per_certified_change_usd: number | null;
  /** Every unit.halted, by whose fault. */
  readonly halts: Readonly<Record<HaltClass, number>>;
  /** Changes on the default branch: merged by the factory, or outside it. */
  readonly delivered: number;
  /** Of those, merged with a CERTIFIED certificate. */
  readonly certified_delivered: number;
  /** Hours from the ticket reaching the factory to its merge, over delivered changes; null when none. */
  readonly lead_time_hours: LeadTime | null;
  /** Certified changes delivered per week of the window; null without a window. */
  readonly certified_per_week: number | null;
  /** A person's steps on these tickets after sending them: stops, recoveries, clarifications, exceptions, sign-offs, fixes filed and merges by hand. */
  readonly touches: number;
  /** Touches over certified changes delivered; null when none was. */
  readonly touches_per_certified_change: number | null;
  /** The delivered tickets these numbers count. */
  readonly delivered_units: readonly string[];
}

export interface TeamView {
  /** Requester as membership knows them (member id), else as the tracker named them; null when intake recorded none. */
  readonly requesters: readonly ({ readonly requester: string | null; readonly teams: readonly string[] } & TeamStats)[];
  /** Teams from membership's `teams`; a ticket counts in every team of its requester. */
  readonly teams: readonly ({ readonly team: string; readonly requesters: readonly string[] } & TeamStats)[];
  /** Per builder agent, so the standard can be seen to hold whichever agent builds. */
  readonly agents: readonly ({ readonly agent: string | null } & TeamStats)[];
  /** The whole line. */
  readonly line: TeamStats;
  /** The window the numbers cover, in days from `now`; null for all time. */
  readonly window_days: number | null;
  /** Test-integrity findings that weaken the tests, on at least RECURRING_MIN_TICKETS tickets. */
  readonly findings: readonly { readonly kind: WeakeningKind; readonly tickets: readonly { readonly unit_id: string; readonly requester: string | null; readonly files: readonly string[] }[] }[];
}

/** One unit's test-integrity findings, from its evidence records. */
export interface UnitFindings {
  readonly unit_id: string;
  readonly findings: readonly IntegrityFinding[];
}

export function teamVisible(roles: readonly Role[]): boolean {
  return anyRoleGrants("team_view", roles, {});
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Every recorded test.integrity finding, per unit; the attempts of a unit together. */
export function integrityFindings(consumerRoot: string): UnitFindings[] {
  const byUnit = new Map<string, IntegrityFinding[]>();
  for (const r of new EvidenceStore({ repoRoot: consumerRoot }).listValid()) {
    if (r.gate_id !== TEST_INTEGRITY_GATE || !r.unit_id) continue;
    const found = (r.summary as { findings?: IntegrityFinding[] } | undefined)?.findings ?? [];
    byUnit.set(r.unit_id, [...(byUnit.get(r.unit_id) ?? []), ...found]);
  }
  return [...byUnit].map(([unit_id, findings]) => ({ unit_id, findings }));
}

const quantile = (sorted: readonly number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;

/**
 * The team view over `days` from `now` (tickets that reached the factory in
 * that window), or all time when `days` is absent.
 */
export function buildTeamView(o: { readonly state: FactoryState; readonly events: readonly EventEnvelope[]; readonly members: readonly MemberRow[]; readonly findings: readonly UnitFindings[]; readonly now?: Date; readonly days?: number }): TeamView {
  // A unit's latest decision is its verdict, as the read model and portfolio count it.
  const verdict = new Map<string, string>();
  const halts = new Map<string, HaltClass[]>();
  const merges = new Map<string, { at: number; certified: boolean }>();
  const touches = new Map<string, number>();
  const touch = (id: string): void => void touches.set(id, (touches.get(id) ?? 0) + 1);
  for (const e of o.events) {
    if (!e.unit_id) continue;
    const p = e.payload as Record<string, unknown>;
    if (e.type === "certify.decided") verdict.set(e.unit_id, p["verdict"] as string);
    if (e.type === "unit.halted") halts.set(e.unit_id, [...(halts.get(e.unit_id) ?? []), haltClassOf(p["halt_code"] as string)]);
    if (e.type === "merge.merged") merges.set(e.unit_id, { at: Date.parse(e.ts), certified: true });
    if (e.type === "unit.merged") {
      merges.set(e.unit_id, { at: Date.parse(e.ts), certified: p["certified"] === true });
      if (typeof p["merged_by"] !== "string" || !AUTOMATION.test(p["merged_by"])) touch(e.unit_id);
    }
    if (e.type === "unit.merged_with_exception") merges.set(e.unit_id, { at: Date.parse(e.ts), certified: false });
    if (e.type === "operator_action" && TOUCH_ACTIONS.has(p["action"] as string)) touch(e.unit_id);
  }
  const now = (o.now ?? new Date()).getTime();
  const from = o.days !== undefined ? now - o.days * 24 * HOUR_MS : null;
  // Trackers name one person several ways; membership's id and aliases make them one requester.
  const memberOf = (name: string | null | undefined): MemberRow | undefined => o.members.find((m) => isMe(m, name));
  const requesterOf = (u: UnitSummary): string | null => {
    const name = o.state.runs[u.run_id]?.requester ?? null;
    return memberOf(name)?.id ?? name;
  };
  // A ticket counts from when it reached the factory: its unit's first event.
  const units = Object.entries(o.state.units)
    .filter(([, u]) => from === null || Date.parse(u.created_at ?? o.state.runs[u.run_id]?.started_at ?? "") >= from)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const stats = (list: readonly (readonly [string, UnitSummary])[]): TeamStats => {
    const built = list.filter(([id]) => verdict.get(id) === "CERTIFIED");
    const cost = built.reduce((n, [, u]) => n + (u.cost?.usd ?? 0), 0);
    const classes = list.flatMap(([id]) => halts.get(id) ?? []);
    const delivered = list.filter(([id]) => merges.has(id));
    const certifiedDelivered = delivered.filter(([id]) => merges.get(id)!.certified).length;
    const lead = delivered.map(([id, u]) => (merges.get(id)!.at - Date.parse(u.created_at ?? o.state.runs[u.run_id]?.started_at ?? "")) / HOUR_MS).filter((h) => Number.isFinite(h) && h >= 0).sort((a, b) => a - b);
    const touched = list.reduce((n, [id]) => n + (touches.get(id) ?? 0), 0);
    return {
      tickets: list.length, built: built.length,
      first_pass_rate: built.length === 0 ? null : round6(built.filter(([, u]) => u.attempts?.length === 1).length / built.length),
      cost_per_certified_change_usd: built.length === 0 ? null : round6(cost / built.length),
      halts: { agent: classes.filter((c) => c === "agent").length, platform: classes.filter((c) => c === "platform").length },
      delivered: delivered.length, certified_delivered: certifiedDelivered,
      lead_time_hours: lead.length === 0 ? null : { median: round6(quantile(lead, 0.5)), p90: round6(quantile(lead, 0.9)) },
      certified_per_week: o.days === undefined ? null : round6(certifiedDelivered / ((o.days * 24 * HOUR_MS) / WEEK_MS)),
      touches: touched,
      touches_per_certified_change: certifiedDelivered === 0 ? null : round6(touched / certifiedDelivered),
      delivered_units: delivered.map(([id]) => id),
    };
  };
  const names = [...new Set(units.map(([, u]) => requesterOf(u)))].sort((a, b) => (a === null ? 1 : b === null ? -1 : a < b ? -1 : 1));
  const teamsOf = (r: string | null): readonly string[] => (r === null ? [] : o.members.find((m) => m.id === r)?.teams ?? []);
  const requesters = names.map((r) => ({ requester: r, teams: teamsOf(r), ...stats(units.filter(([, u]) => requesterOf(u) === r)) }));
  const teams = [...new Set(requesters.flatMap((r) => r.teams))].sort().map((team) => {
    const who = requesters.filter((r) => r.teams.includes(team)).map((r) => r.requester!);
    return { team, requesters: who, ...stats(units.filter(([, u]) => who.includes(requesterOf(u)!))) };
  });
  const known = new Map(units);
  const byKind = new Map<WeakeningKind, Map<string, Set<string>>>();
  for (const { unit_id, findings } of o.findings) {
    if (!known.has(unit_id)) continue;
    for (const f of findings.filter(weakens)) {
      const tickets = byKind.get(f.kind) ?? new Map<string, Set<string>>();
      tickets.set(unit_id, (tickets.get(unit_id) ?? new Set<string>()).add(f.file));
      byKind.set(f.kind, tickets);
    }
  }
  const findings = [...byKind].filter(([, t]) => t.size >= RECURRING_MIN_TICKETS).sort(([a], [b]) => (a < b ? -1 : 1)).map(([kind, t]) => ({
    kind,
    tickets: [...t].sort(([a], [b]) => (a < b ? -1 : 1)).map(([unit_id, files]) => ({ unit_id, requester: requesterOf(known.get(unit_id)!), files: [...files].sort() })),
  }));
  const agentNames = [...new Set(units.map(([, u]) => u.agent ?? null))].sort((a, b) => (a === null ? 1 : b === null ? -1 : a < b ? -1 : 1));
  const agents = agentNames.map((agent) => ({ agent, ...stats(units.filter(([, u]) => (u.agent ?? null) === agent)) }));
  return { requesters, teams, agents, line: stats(units), window_days: o.days ?? null, findings };
}
