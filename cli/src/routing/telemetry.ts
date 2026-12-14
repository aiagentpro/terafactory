// Outcome telemetry per repository (FR-ROUTE-01, design.md §11.8):
// by agent and ticket class, how often units certify, in how many attempts,
// and at what cost per certified change. Derived only from the repository's
// own records — each attempt's provenance record (agent, class, attempt,
// cost) and each certificate (verdict, and the record digest it binds) —
// never from the floor's event projection, so routing reads the same facts
// the certificates prove. A unit that never certified and was last stopped by
// a HALT outside the agent's work (its account, the environment, the ticket,
// a person) is counted apart, as a platform halt, not against the agent
// (halt-class.ts); the HALT is read from the run's own event log.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readCertificates } from "../floor/records.ts";
import { storedFor } from "../provenance/record.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { ulidTime } from "../runtime/ulid.ts";
import { DEFAULT_TICKET_CLASS } from "./ticket-class.ts";
import { pairKey } from "./candidate.ts";
import { isPlatformHalt } from "./halt-class.ts";

// A hand-over at an account limit: the platform stopped the agent, not its work.
const AGENT_LIMIT_HALT = "agent_limit";
import { readEventLog } from "../loop/event-log.ts";
import { eventsPath } from "../loop/run-registry.ts";
import { combinedSource, usdSourceOf } from "./rate-card.ts";
import type { AgentId, UsdSource } from "../types/generated/vocabulary.ts";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The ticket_class of a statistic over every class. */
export const ALL_CLASSES = "all";

export interface TelemetryWindow {
  readonly since: string;
  readonly until: string;
}

/** One agent on one ticket class over the window; the telemetry.schema statistics plus what routing and the floor also need. */
export interface OutcomeStatistic {
  readonly ticket_class: string;
  readonly agent: AgentId;
  /** The record's key: the agent, or with `pairs` the agent and the model and effort its units were asked for (routing/candidate.ts). */
  readonly candidate: string;
  /** Units the agent worked on in the window and could have finished: those a platform halt stopped are counted apart. */
  readonly sample_size: number;
  /** Units stopped, uncertified, by a HALT the agent did not cause (halt-class.ts PLATFORM_HALTS). */
  readonly platform_halts: number;
  readonly certified: number;
  /** Certified units over units. */
  readonly pass_rate: number;
  /** Units certified on their first attempt, over units; an attempt the factory caused (its inspector's proofs revised) does not count against the agent. */
  readonly first_pass_rate: number;
  readonly mean_attempts: number;
  /** Cost of every attempt over certified units; null while nothing certified. */
  readonly cost_per_certified_usd: number | null;
  /** Where its dollars came from: rate_card when any were priced from policy; null when some attempt's were not reported. */
  readonly usd_source: UsdSource | null;
  /** Days from the unit most recently worked to the end of the window. */
  readonly recency_days: number;
  /** Median of the agent's own session time on each certified unit, in minutes; null while nothing certified. */
  readonly median_minutes_to_certified: number | null;
}

/** One UTC day of the window: units certified that day and what every unit that day cost per certified change. */
export interface DailyCost {
  readonly day: string;
  readonly certified: number;
  /** Null on a day nothing certified. */
  readonly cost_per_certified_usd: number | null;
  readonly usd_source: UsdSource | null;
}

export interface Telemetry {
  readonly window: TelemetryWindow;
  readonly statistics: readonly OutcomeStatistic[];
  /** Days with a unit worked, oldest first; a day counts a unit by its newest attempt, like the statistics. */
  readonly daily: readonly DailyCost[];
}

interface UnitOutcome {
  agent: AgentId;
  candidate: string;
  ticketClass: string;
  attempts: number;
  /** Attempts the factory caused on the unit (proofs revised), not the agent's to answer for. */
  factoryAttempts: number;
  durationMs: number;
  usd: number;
  usdSource: UsdSource | null;
  lastAt: number;
  digests: Set<string>;
  /** The unit's last HALT code in its run, if it halted. */
  halt?: string;
}

/** The window of `days` ending at `now`. */
export function telemetryWindow(now: Date, days: number): TelemetryWindow {
  return { since: new Date(now.getTime() - days * DAY_MS).toISOString(), until: now.toISOString() };
}

/**
 * Computes outcome telemetry over `window` from the provenance records under
 * `.terafactory/runtime/runs/` and the certificates under
 * `.terafactory/certificates/`. A unit counts in the window by its newest
 * attempt record; units no agent is recorded for (none, or auto before
 * routing chose) are not attributed to any agent. Deterministic for the same
 * records and window.
 */
export function computeTelemetry(consumerRoot: string, window: TelemetryWindow, opts: { readonly allClasses?: boolean; readonly classOf?: (ticketClass: string) => string; readonly pairs?: boolean } = {}): Telemetry {
  const since = Date.parse(window.since);
  const until = Date.parse(window.until);
  const runs = join(runtimeDir(consumerRoot), "runs");
  const units = new Map<string, UnitOutcome>();
  for (const run of existsSync(runs) ? readdirSync(runs).sort() : []) {
    const { halts, limited, revised } = lastHalts(join(runs, run));
    const attempts = join(runs, run, "attempts");
    for (const unitId of existsSync(attempts) ? readdirSync(attempts).sort() : []) {
      const all = storedFor(join(runs, run), unitId);
      const ticketClass = all.map((s) => s.record.inputs?.ticket_class).find((c): c is string => c !== undefined) ?? DEFAULT_TICKET_CLASS;
      // Each agent that worked the unit is credited with its own attempts, cost and certificate, never another agent's.
      const agents = [...new Set(all.map((s) => s.record.agent?.id).filter((a): a is AgentId => a !== undefined))];
      for (const agent of agents) {
        const stored = all.filter((s) => s.record.agent?.id === agent);
        const lastAt = Math.max(...stored.map((s) => ulidTime(s.record.provenance_id) ?? 0));
        if (lastAt < since || lastAt > until) continue;
        // The model and effort the agent's newest attempt was asked to run on: a pair's record is its own.
        const asked = [...stored].sort((a, b) => b.record.attempt_no - a.record.attempt_no)[0]?.record.model_asked;
        const newest = Math.max(...all.map((s) => s.record.attempt_no));
        units.set(`${run}/${unitId}/${agent}`, {
          agent,
          candidate: opts.pairs ? pairKey(agent, asked) : agent,
          ticketClass,
          attempts: stored.length,
          factoryAttempts: revised.get(unitId) ?? 0,
          durationMs: stored.reduce((sum, s) => sum + (s.record.execution.cost?.duration_ms ?? 0), 0),
          usd: stored.reduce((sum, s) => sum + (s.record.execution.cost?.usd ?? 0), 0),
          usdSource: combinedSource(stored.map((s) => usdSourceOf(s.record.execution.cost))),
          lastAt,
          digests: new Set(stored.map((s) => s.digest)),
          // The unit's halt is the agent's only when the agent made its newest attempt; an agent that handed the unit on at its limit stopped there.
          ...(halts.has(unitId) && stored.some((s) => s.record.attempt_no === newest) ? { halt: halts.get(unitId)! } : limited.get(unitId)?.has(agent) ? { halt: AGENT_LIMIT_HALT } : {}),
        });
      }
    }
  }
  // A unit is certified when a CERTIFIED certificate binds one of its own records.
  const certifiedDigests = new Set(readCertificates(consumerRoot).valid.filter((c) => c.certificate.verdict === "CERTIFIED").flatMap((c) => (c.certificate.provenance ? [c.certificate.provenance.record_digest] : [])));
  const groups = new Map<string, { class: string; agent: AgentId; candidate: string; units: { outcome: UnitOutcome; certified: boolean }[]; platform: UnitOutcome[] }>();
  for (const u of units.values()) {
    // All classes together: one statistic per agent, as the Agents view's All work column shows it.
    // Or each class as the caller names it: sharing collapses unlisted classes into one.
    const cls = opts.allClasses ? ALL_CLASSES : opts.classOf ? opts.classOf(u.ticketClass) : u.ticketClass;
    const key = `${cls}\u0000${u.candidate}`;
    const g = groups.get(key) ?? { class: cls, agent: u.agent, candidate: u.candidate, units: [], platform: [] };
    const certified = [...u.digests].some((d) => certifiedDigests.has(d));
    if (!certified && u.halt !== undefined && isPlatformHalt(u.halt)) g.platform.push(u);
    else g.units.push({ outcome: u, certified });
    groups.set(key, g);
  }
  const statistics = [...groups.values()].map((g): OutcomeStatistic => {
    const n = g.units.length;
    const certified = g.units.filter((u) => u.certified).length;
    const firstPass = g.units.filter((u) => u.certified && u.outcome.attempts - u.outcome.factoryAttempts <= 1).length;
    const minutes = g.units.filter((u) => u.certified).map((u) => u.outcome.durationMs / MINUTE_MS);
    const usd = g.units.reduce((s, u) => s + u.outcome.usd, 0);
    // An agent whose every unit a platform halt stopped has no record of its own yet: zero units, not zero percent.
    const of = (x: number): number => (n === 0 ? 0 : round(x / n));
    return {
      ticket_class: g.class,
      agent: g.agent,
      candidate: g.candidate,
      sample_size: n,
      platform_halts: g.platform.length,
      certified,
      pass_rate: of(certified),
      first_pass_rate: of(firstPass),
      mean_attempts: of(g.units.reduce((s, u) => s + u.outcome.attempts, 0)),
      cost_per_certified_usd: certified === 0 ? null : round(usd / certified),
      usd_source: combinedSource(g.units.map((u) => u.outcome.usdSource)),
      median_minutes_to_certified: minutes.length === 0 ? null : round(median(minutes)),
      recency_days: round((until - Math.max(...[...g.units.map((u) => u.outcome), ...g.platform].map((u) => u.lastAt))) / DAY_MS),
    };
  }).sort((a, b) => (a.ticket_class === b.ticket_class ? (a.candidate < b.candidate ? -1 : 1) : a.ticket_class < b.ticket_class ? -1 : 1));
  const days = new Map<string, { certified: number; usd: number; sources: (UsdSource | null)[] }>();
  for (const g of groups.values()) {
    for (const u of g.units) {
      const day = new Date(u.outcome.lastAt).toISOString().slice(0, 10);
      const d = days.get(day) ?? { certified: 0, usd: 0, sources: [] };
      days.set(day, { certified: d.certified + (u.certified ? 1 : 0), usd: d.usd + u.outcome.usd, sources: [...d.sources, u.outcome.usdSource] });
    }
  }
  const daily = [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, d]): DailyCost => ({ day, certified: d.certified, cost_per_certified_usd: d.certified === 0 ? null : round(d.usd / d.certified), usd_source: combinedSource(d.sources) }));
  return { window, statistics, daily };
}

/** unit_id → its last `unit.halted` code in the run at `runDir`, the builders limited on it, and the attempts its inspector's revised proofs caused. */
function lastHalts(runDir: string): { readonly halts: Map<string, string>; readonly limited: Map<string, Set<string>>; readonly revised: Map<string, number> } {
  const halts = new Map<string, string>();
  const limited = new Map<string, Set<string>>();
  const revised = new Map<string, number>();
  const path = eventsPath(runDir);
  if (!existsSync(path)) return { halts, limited, revised };
  for (const e of readEventLog(path)) {
    if (typeof e.unit_id !== "string") continue;
    if (e.type === "attempt.feedback" && (e.payload as { reason?: unknown }).reason === "proofs_revised") revised.set(e.unit_id, (revised.get(e.unit_id) ?? 0) + 1);
    if (e.type === "unit.halted") halts.set(e.unit_id, (e.payload as { halt_code: string }).halt_code);
    // A builder whose account hit its limit on the unit, which went on with another agent.
    const p = e.payload as { agent?: unknown; station?: unknown };
    if (e.type === "agent.limited" && p.station === "builder" && typeof p.agent === "string") limited.set(e.unit_id, (limited.get(e.unit_id) ?? new Set()).add(p.agent));
  }
  return { halts, limited, revised };
}

function median(xs: readonly number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Four decimals: stable across platforms, finer than any decision routing makes.
const round = (x: number): number => Math.round(x * 10_000) / 10_000;

/** What each agent's sessions cost in `window`, from the attempts' provenance records (a credential's usage). */
export function agentSpend(consumerRoot: string, window: TelemetryWindow): ReadonlyMap<string, number> {
  const since = Date.parse(window.since);
  const until = Date.parse(window.until);
  const runs = join(runtimeDir(consumerRoot), "runs");
  const spend = new Map<string, number>();
  for (const run of existsSync(runs) ? readdirSync(runs).sort() : []) {
    const attempts = join(runs, run, "attempts");
    for (const unitId of existsSync(attempts) ? readdirSync(attempts).sort() : []) {
      for (const { record } of storedFor(join(runs, run), unitId)) {
        const agent = record.agent?.id;
        const at = ulidTime(record.provenance_id) ?? 0;
        if (agent === undefined || at < since || at > until) continue;
        spend.set(agent, (spend.get(agent) ?? 0) + (record.execution.cost?.usd ?? 0));
      }
    }
  }
  return spend;
}
