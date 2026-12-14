// View models for the floor-level views (docs/design.md §13.7, PRD §8.2):
// andon inbox, DAG with blast radius, timeline, cost, throughput and the
// Agents view. Pure functions of the viewer's FactoryState and a clock, so
// sorting, filtering and every empty state are tested without a DOM.

import type { FactoryState, UnitSummary } from "../../cli/src/types/generated/factory-state.ts";
import type { QuestionCategory, Station } from "../../cli/src/types/generated/vocabulary.ts";
import { QUESTION_CATEGORIES, QUESTION_CATEGORY_TITLES } from "../../cli/src/loop/question-category.ts";
import { approvalText, haltText, recoveryLabel } from "./board.ts";

export const FLOOR_VIEWS = [
  ["board", "Board"], ["backlog", "Backlog"], ["andon", "Needs a person"], ["dag", "Dependencies"], ["timeline", "Timeline"],
  ["cost", "Cost"], ["throughput", "Throughput"], ["policy", "Policy"],
] as const;
export type FloorViewId = (typeof FLOOR_VIEWS)[number][0];

/** A view older than this has missed three of the server's 10 s refreshes (FLOOR_REFRESH_MS): it is stale, not live. */
export const STALE_AFTER_MS = 30_000;

export function isStale(receivedAt: number | null, now: number): boolean {
  return receivedAt !== null && now - receivedAt > STALE_AFTER_MS;
}

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---- Andon inbox --------------------------------------------------------

export interface InboxItem {
  readonly unitId: string;
  readonly kind: "stopped" | "unclear" | "approval" | "answer";
  readonly station: Station;
  readonly cause: string;
  readonly recovery: readonly string[];
  readonly since: string | null;
  /** A stop for an answer: its category and every question the builder asked. */
  readonly question?: NonNullable<NonNullable<UnitSummary["halt"]>["question"]>;
}

export type InboxSort = "oldest" | "station" | "unit";
/** Everything, one kind, or the answers of one question category. */
export type InboxFilter = "all" | "stopped" | "unclear" | "answer" | QuestionCategory;

/** The inbox's filters with their labels: the kinds, then one per question category. */
export const INBOX_FILTERS: readonly (readonly [InboxFilter, string])[] = [
  ["all", "Everything"], ["answer", "Needs an answer"], ["stopped", "Stopped units"], ["unclear", "Unclear results"],
  ...QUESTION_CATEGORIES.map((c) => [c, `Answer: ${QUESTION_CATEGORY_TITLES[c]}`] as const),
];

/**
 * Halted units, and units whose checks came back unclear (INCONCLUSIVE)
 * and so cannot pass the policy gate until something changes (PRD §8.2:
 * "HALTs and blocking conditional results only").
 */
export function andonInbox(state: FactoryState, sort: InboxSort = "oldest", filter: InboxFilter = "all"): InboxItem[] {
  const items: InboxItem[] = [];
  for (const [id, u] of Object.entries(state.units)) {
    // Held only for a signature: an approval for the person who signs, not a stop.
    if (u.state === "halted" && u.awaiting_approval) {
      items.push({ unitId: id, kind: "approval", station: u.station, since: u.awaiting_approval.since ?? u.halt?.at ?? null, cause: approvalText(u.awaiting_approval.roles), recovery: [] });
      continue;
    }
    // The builder stopped with questions: the inbox asks for an answer, under the question's category.
    if (u.state === "halted" && u.halt?.question) {
      items.push({ unitId: id, kind: "answer", station: u.station, since: u.halt.at ?? null, cause: haltText(u.halt), recovery: ["Answer the questions"], question: u.halt.question });
      continue;
    }
    if (u.state === "halted") {
      items.push({
        unitId: id, kind: "stopped", station: u.station, since: u.halt?.at ?? null,
        cause: u.halt ? haltText(u.halt) : "Stopped; the cause is not recorded yet",
        recovery: (u.halt?.recovery_actions ?? []).map(recoveryLabel),
      });
      continue;
    }
    const unclear = Object.entries(u.gates ?? {}).filter(([, g]) => g.outcome === "INCONCLUSIVE").map(([g]) => g).sort();
    if (unclear.length > 0 && (u.state === "verifying" || u.state === "building")) {
      items.push({ unitId: id, kind: "unclear", station: u.station, since: null, cause: `Unclear result from ${unclear.join(", ")}`, recovery: [] });
    }
  }
  const kept = filter === "all" ? items : items.filter((i) => i.kind === filter || i.question?.category === filter);
  const stationOrder = (s: Station): number => ["Backlog", "Planned", "Building", "Testing", "Certified", "Releasing", "Released"].indexOf(s);
  return kept.sort((a, b) => {
    if (sort === "station") return stationOrder(a.station) - stationOrder(b.station) || byKey(a.unitId, b.unitId);
    if (sort === "unit") return byKey(a.unitId, b.unitId);
    // Oldest stop first; an item with no recorded time goes last.
    return (a.since ?? "~").localeCompare(b.since ?? "~") || byKey(a.unitId, b.unitId);
  });
}

// ---- DAG ------------------------------------------------------------------

export interface DagNode {
  readonly id: string;
  readonly depth: number;
  readonly state: UnitSummary["state"] | "outside";
  readonly title: string | null;
}

export interface DagView {
  /** Units with a recorded blocker or blocking another, laid out in layers. */
  readonly nodes: readonly DagNode[];
  /** Units that wait on nothing and block nothing, listed apart so the graph stays readable. */
  readonly independent: readonly DagNode[];
  /** `from` blocks `to`: the edge points from a blocker to the unit waiting on it. */
  readonly edges: readonly { readonly from: string; readonly to: string }[];
  readonly depth: number;
}

/**
 * Units and the recorded tracker blockers between them, layered so every
 * blocker sits left of what it blocks. A blocker not on this floor is an
 * `outside` node. A cycle (a tracker allows one) is broken by ignoring the
 * edge that closes it for layering; the edge is still drawn.
 */
export function dagView(state: FactoryState): DagView {
  const unitOfRun = new Map<string, string[]>();
  for (const [id, u] of Object.entries(state.units)) unitOfRun.set(u.run_id, [...(unitOfRun.get(u.run_id) ?? []), id]);
  const edges: { from: string; to: string }[] = [];
  for (const [runId, run] of Object.entries(state.runs)) {
    for (const to of unitOfRun.get(runId) ?? []) for (const from of run.blocked_by ?? []) edges.push({ from, to });
  }
  const ids = new Set([...Object.keys(state.units), ...edges.map((e) => e.from)]);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const d = Math.max(-1, ...edges.filter((e) => e.to === id).map((e) => depthOf(e.from))) + 1;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
  const all = [...ids].sort(byKey).map((id) => {
    const u = state.units[id];
    return { id, depth: depthOf(id), state: u ? u.state : ("outside" as const), title: u ? state.runs[u.run_id]?.title ?? null : null };
  });
  const nodes = all.filter((n) => linked.has(n.id));
  return { nodes, independent: all.filter((n) => !linked.has(n.id)), edges: edges.sort((a, b) => byKey(a.from, b.from) || byKey(a.to, b.to)), depth: Math.max(0, ...nodes.map((n) => n.depth)) };
}

/** Every unit that waits, directly or through others, on `id`: what a failure there would hold up. */
export function blastRadius(dag: DagView, id: string): string[] {
  const out = new Set<string>();
  const walk = (from: string): void => {
    for (const e of dag.edges) if (e.from === from && !out.has(e.to)) {
      out.add(e.to);
      walk(e.to);
    }
  };
  walk(id);
  out.delete(id);
  return [...out].sort(byKey);
}

// ---- Timeline -------------------------------------------------------------

export interface TimelineBar {
  readonly attemptNo: number;
  readonly start: number;
  readonly end: number;
  readonly outcome: string;
}

export interface TimelineRow {
  readonly unitId: string;
  readonly agent: string | null;
  readonly bars: readonly TimelineBar[];
}

export interface TimelineView {
  readonly from: number;
  readonly to: number;
  readonly rows: readonly TimelineRow[];
  /** The most attempts running at once in the window: parallelism made visible. */
  readonly peakParallel: number;
}

/** The shortest span the timeline draws, so a burst of short attempts is still readable. */
const TIMELINE_MIN_SPAN_MS = 3_600_000;

/**
 * Attempts that ended in the `windowMs` before `now`, one row per unit,
 * earliest first; the drawn span starts at the earliest such attempt (at
 * least an hour), so minutes-long attempts stay visible. Attempts without a
 * recorded duration are not drawn.
 */
export function timelineView(state: FactoryState, now: number, windowMs = 86_400_000): TimelineView {
  const limit = now - windowMs;
  const rows: TimelineRow[] = [];
  for (const [id, u] of Object.entries(state.units)) {
    const bars = (u.attempts ?? []).flatMap((a) => {
      if (!a.ended_at || a.duration_ms === undefined) return [];
      const end = Date.parse(a.ended_at);
      const start = end - a.duration_ms;
      return end >= limit && start <= now ? [{ attemptNo: a.attempt_no, start: Math.max(start, limit), end: Math.min(end, now), outcome: a.terminal_state }] : [];
    });
    if (bars.length > 0) rows.push({ unitId: id, agent: u.agent ?? null, bars });
  }
  const earliest = Math.min(now, ...rows.flatMap((r) => r.bars.map((b) => b.start)));
  const from = Math.max(limit, Math.min(earliest, now - TIMELINE_MIN_SPAN_MS));
  rows.sort((a, b) => a.bars[0]!.start - b.bars[0]!.start || byKey(a.unitId, b.unitId));
  // Half-open spans, at least 1 ms, so attempts too short to measure still count as running.
  const points = rows.flatMap((r) => r.bars.flatMap((b) => [[b.start, 1], [Math.max(b.end, b.start + 1), -1]] as const)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let running = 0;
  let peak = 0;
  for (const [, delta] of points) {
    running += delta;
    peak = Math.max(peak, running);
  }
  return { from, to: now, rows, peakParallel: peak };
}

// ---- Cost -----------------------------------------------------------------

export interface CostRow {
  readonly unitId: string;
  readonly agent: string | null;
  readonly state: UnitSummary["state"];
  readonly attempts: number;
  readonly tokens: number;
  readonly usd: number;
  readonly certified: boolean;
  /** Certified with a signature, the same test the card's seal uses. */
  readonly signed: boolean;
}

export type CostSort = "usd" | "attempts" | "unit";

export interface CostView {
  readonly rows: readonly CostRow[];
  readonly totalUsd: number;
  readonly costPerCertified: number | null;
  readonly byAgent: readonly { readonly agent: string; readonly usd: number; readonly units: number }[];
}

export function costView(state: FactoryState, sort: CostSort = "usd"): CostView {
  const rows = Object.entries(state.units).map(([id, u]) => ({
    unitId: id, agent: u.agent ?? null, state: u.state, attempts: u.attempts?.length ?? 0,
    tokens: (u.cost?.tokens_in ?? 0) + (u.cost?.tokens_out ?? 0), usd: u.cost?.usd ?? 0,
    certified: u.certificate_id !== null && u.certificate_id !== undefined,
    signed: u.signed === true && u.certificate_id !== null && u.certificate_id !== undefined,
  }));
  rows.sort((a, b) => (sort === "unit" ? byKey(a.unitId, b.unitId) : sort === "attempts" ? b.attempts - a.attempts || byKey(a.unitId, b.unitId) : b.usd - a.usd || byKey(a.unitId, b.unitId)));
  const agents = new Map<string, { usd: number; units: number }>();
  for (const r of rows) if (r.agent) {
    const a = agents.get(r.agent) ?? { usd: 0, units: 0 };
    agents.set(r.agent, { usd: a.usd + r.usd, units: a.units + 1 });
  }
  const cpc = state.throughput.cost_per_certified_change_usd;
  return {
    rows,
    totalUsd: Math.round(rows.reduce((s, r) => s + r.usd, 0) * 1e6) / 1e6,
    costPerCertified: cpc > 0 ? cpc : null,
    byAgent: [...agents].map(([agent, v]) => ({ agent, usd: Math.round(v.usd * 1e6) / 1e6, units: v.units })).sort((a, b) => b.usd - a.usd || byKey(a.agent, b.agent)),
  };
}

// ---- Throughput -------------------------------------------------------------

export interface ThroughputDay {
  readonly endsAt: string;
  readonly certified: number;
  readonly released: number;
  readonly held: number;
  readonly usd: number;
}

export function throughputView(state: FactoryState): { readonly days: readonly ThroughputDay[]; readonly peak: number; readonly empty: boolean } {
  const days = (state.throughput.daily ?? []).map((d) => ({ endsAt: d.ends_at, certified: d.certified, released: d.released, held: d.held, usd: d.usd }));
  const peak = Math.max(0, ...days.map((d) => Math.max(d.certified, d.released, d.held)));
  return { days, peak, empty: days.every((d) => d.certified + d.released + d.held === 0) };
}

// ---- Agents -----------------------------------------------------------------

export interface AgentRow {
  readonly agent: string;
  readonly working: number;
  readonly certified: number;
  /** Inspections it finished on other agents' work; an agent may have only this. */
  readonly inspected: number;
  /** Certified on the first attempt, over certified; null before any certification. */
  readonly firstPassRate: number | null;
  readonly costPerCertified: number | null;
}

export function agentsView(state: FactoryState): AgentRow[] | null {
  if (!state.agents) return null;
  return Object.entries(state.agents).map(([agent, a]) => ({
    agent, working: a.units_working, certified: a.certified, inspected: a.inspected,
    firstPassRate: a.certified > 0 ? a.first_pass_certified / a.certified : null,
    costPerCertified: a.certified > 0 ? a.cost_per_certified_change_usd : null,
  })).sort((a, b) => b.certified - a.certified || byKey(a.agent, b.agent));
}

export function percent(rate: number | null): string {
  return rate === null ? "Not recorded yet" : `${Math.round(rate * 100)}%`;
}
