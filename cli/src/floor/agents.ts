// The Agents view's data (FR-ROUTE-01/02, design.md §13.7): the
// outcome telemetry routing reads, which agent routing prefers per
// kind of work now, cost per certified change by day with the day harness:
// auto was first used, and the routing decisions the viewer may see. One
// server-side report, so the page, the API and `terafactory telemetry
// --json` show the same numbers.

import type { Role } from "./roles.ts";
import type { RoutingConfig } from "../config/config-loader.ts";
import { route, routingReason } from "../routing/route.ts";
import { DEFAULT_TICKET_CLASS } from "../routing/ticket-class.ts";
import { computeTelemetry, telemetryWindow, type DailyCost, type OutcomeStatistic, type TelemetryWindow } from "../routing/telemetry.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { RoutingDecision } from "../types/generated/routing-decision.ts";
import { runVisible, type Subject } from "./authz.ts";
import { limitedAgents } from "../routing/agent-limits.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE } from "../loop/proof-methods.ts";
import { PLAN_UNIT_PREFIX } from "../loop/factory-queue.ts";
import { DEFAULT_ROUTING_MIN_SAMPLES } from "../config/config-loader.ts";

// The panel shows the latest decisions; older ones are in the event log and its export.
export const MAX_DECISIONS = 20;

export type AgentsDecision = RoutingDecision & { readonly unit_id: string; readonly run_id: string; readonly ts: string; readonly reason: string };

export interface AgentsView {
  readonly window: TelemetryWindow;
  readonly statistics: readonly OutcomeStatistic[];
  /** Per record (agent, model and effort) over every kind of work (ticket_class `all`): the models listed under each agent. */
  readonly overall: readonly OutcomeStatistic[];
  /** Per agent, whatever model it ran, overall and per kind of work: the table's rows. */
  readonly by_agent: { readonly overall: readonly OutcomeStatistic[]; readonly statistics: readonly OutcomeStatistic[] };
  readonly daily: readonly DailyCost[];
  /** Kinds of work: the configured ticket classes, then any with outcomes, then default. */
  readonly kinds: readonly string[];
  readonly routing: {
    /** harness: auto is the policy in force. */
    readonly on: boolean;
    /** When the first routing.decided was recorded: the day routing was switched on, as the record shows it. */
    readonly since: string | null;
    /** Kind of work → the agent routing chooses for it now, from the same telemetry; empty while routing is off. */
    readonly preferred: Readonly<Record<string, string>>;
    /** Kind of work → per agent, the units it still needs before routing reads its record there; only kinds still being explored. */
    readonly samples_needed: Readonly<Record<string, Readonly<Record<string, number>>>>;
    /** Below this many units, a rate says nothing yet and is not shown as one. */
    readonly min_samples: number;
  };
  /** Latest first, only those on runs the viewer may see. */
  readonly decisions: readonly AgentsDecision[];
  /** Agents at their account's usage limit now, and when each is free. */
  readonly limited: readonly { readonly agent: string; readonly until: string; readonly station: string }[];
  /**
   * Inspections each agent ran in the window: work as real as building, counted apart from it; `caught`, units
   * whose builder its proofs sent back; `undecided`, units on which its proofs decided nothing (INCONCLUSIVE or
   * NOT_RUN); `builder_attempts`, the builder's attempts its own suspect or revised proofs caused; `cost_usd` what its
   * inspections cost, null when any one's dollars are unknown (QA 2026-10-16).
   */
  readonly inspections: readonly InspectorRecord[];
}

export interface InspectorRecord {
  readonly agent: string;
  readonly inspected: number;
  readonly written: number;
  readonly caught: number;
  readonly undecided: number;
  readonly builder_attempts: number;
  readonly cost_usd: number | null;
}

export interface AgentsViewOptions {
  readonly consumerRoot: string;
  readonly events: readonly EventEnvelope[];
  readonly roles: readonly Role[];
  readonly subjectOf: (runId: string) => Subject;
  readonly now: Date;
  readonly windowDays: number;
  readonly auto: boolean;
  readonly policy?: RoutingConfig;
}

export function buildAgentsView(o: AgentsViewOptions): AgentsView {
  // Kept by agent and the model and effort asked for, as routing reads it.
  const telemetry = computeTelemetry(o.consumerRoot, telemetryWindow(o.now, o.windowDays), { pairs: true });
  const configured = (o.policy?.ticket_classes ?? []).map((c) => c.name);
  const kinds = [...new Set([...configured, ...telemetry.statistics.map((s) => s.ticket_class).sort(), DEFAULT_TICKET_CLASS])];
  const on = o.auto && (o.policy?.candidates.length ?? 0) > 0;
  const previews = on ? kinds.map((k) => [k, route("preview", k, telemetry, o.policy!)] as const) : [];
  // The table's rows are records, so routing's candidates are named by the record each reads.
  const keyOf = (id: string): string => o.policy?.keys?.[id] ?? id;
  const preferred = Object.fromEntries(previews.map(([k, d]) => [k, keyOf(d.candidate ?? d.choice)]));
  const samplesNeeded = Object.fromEntries(previews.flatMap(([k, d]) => (d.exploration && d.samples_needed ? [[k, Object.fromEntries(Object.entries(d.samples_needed).map(([id, n]) => [keyOf(id), n]))]] : [])));
  const decided = o.events.filter((e) => e.type === "routing.decided" && e.unit_id);
  const decisions = decided.filter((e) => runVisible(o.roles, o.subjectOf(e.run_id))).reverse().slice(0, MAX_DECISIONS).map((e): AgentsDecision => {
    const d = e.payload as unknown as RoutingDecision;
    return { ...d, unit_id: e.unit_id!, run_id: e.run_id, ts: e.ts, reason: routingReason(d) };
  });
  const overall = computeTelemetry(o.consumerRoot, telemetry.window, { allClasses: true, pairs: true }).statistics;
  const limited = [...limitedAgents(o.consumerRoot, o.now).values()].map((l) => ({ agent: l.agent, until: l.until, station: l.station })).sort((a, b) => (a.agent < b.agent ? -1 : 1));
  const inspections = inspectionsBy(o.events.filter((e) => (e.type === "inspection.finished" || e.type === "gate.finished" || e.type === "attempt.feedback") && !e.unit_id?.startsWith(PLAN_UNIT_PREFIX) && e.ts >= telemetry.window.since && e.ts <= telemetry.window.until && runVisible(o.roles, o.subjectOf(e.run_id))));
  const byAgent = { overall: computeTelemetry(o.consumerRoot, telemetry.window, { allClasses: true }).statistics, statistics: computeTelemetry(o.consumerRoot, telemetry.window).statistics };
  return {
    window: telemetry.window, statistics: telemetry.statistics, overall, by_agent: byAgent, daily: telemetry.daily, kinds,
    routing: { on, since: decided[0]?.ts ?? null, preferred, samples_needed: samplesNeeded, min_samples: o.policy?.min_samples ?? DEFAULT_ROUTING_MIN_SAMPLES },
    decisions, limited, inspections,
  };
}

const HOLDOUT_GATES: ReadonlySet<string> = new Set([HOLDOUT_TEST_GATE, HOLDOUT_RULE_GATE]);

/**
 * Per agent, the inspections it finished, how many it wrote, the units its
 * proofs caught (a holdout gate that failed after it inspected the unit), the
 * units its proofs decided nothing on (the last holdout outcome INCONCLUSIVE
 * or NOT_RUN), the builder attempts its proofs caused, and their cost.
 */
function inspectionsBy(events: readonly EventEnvelope[]): AgentsView["inspections"] {
  const by = new Map<string, { inspected: number; written: number; caught: Set<string>; last: Map<string, string>; attempts: number; usd: number; priced: boolean; costed: number }>();
  const inspector = new Map<string, string>();
  for (const e of events) {
    const unit = `${e.run_id}/${e.unit_id ?? ""}`;
    const p = e.payload as { agent?: unknown; result?: unknown; gate_id?: unknown; outcome?: unknown; cause?: unknown; cost?: { usd?: unknown; usd_source?: unknown } };
    const agent = inspector.get(unit);
    if (e.type === "gate.finished") {
      if (agent !== undefined && typeof p.gate_id === "string" && HOLDOUT_GATES.has(p.gate_id) && typeof p.outcome === "string") {
        if (p.outcome === "FAIL") by.get(agent)!.caught.add(unit);
        by.get(agent)!.last.set(`${unit}\0${p.gate_id}`, p.outcome);
      }
      continue;
    }
    if (e.type === "attempt.feedback") {
      if (agent !== undefined && p.cause === "inspector") by.get(agent)!.attempts++;
      continue;
    }
    if (typeof p.agent !== "string") continue;
    inspector.set(unit, p.agent);
    const c = by.get(p.agent) ?? { inspected: 0, written: 0, caught: new Set<string>(), last: new Map<string, string>(), attempts: 0, usd: 0, priced: true, costed: 0 };
    c.inspected++;
    if (p.result === "written") c.written++;
    // A session that ran and states no source has no known dollars; one with no cost at all ran no session (a kept inspection).
    if (p.cost !== undefined) {
      c.costed++;
      c.usd += typeof p.cost.usd === "number" ? p.cost.usd : 0;
      if (p.cost.usd_source === undefined) c.priced = false;
    }
    by.set(p.agent, c);
  }
  return [...by.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([agent, c]) => ({
    agent, inspected: c.inspected, written: c.written, caught: c.caught.size,
    undecided: new Set([...c.last].filter(([, outcome]) => outcome === "INCONCLUSIVE" || outcome === "NOT_RUN").map(([key]) => key.split("\0")[0]!)).size,
    builder_attempts: c.attempts,
    // Inspections recorded before their cost was have none: no total is shown until one is.
    cost_usd: c.priced && c.costed > 0 ? Math.round(c.usd * 1e6) / 1e6 : null,
  }));
}
