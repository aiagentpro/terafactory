// harness: auto (FR-ROUTE-01, ADR-059, design.md §11.8): the agent
// for a ticket is a deterministic function of policy and the repository's
// own outcome telemetry. Among the policy's candidates, an agent whose
// record on the ticket's class is trusted (enough units, a high enough pass
// rate) and within the cost ceiling is preferred, cheapest first; without
// one, the best pass rate wins; ties go to policy order. Until every
// candidate has routing.min_samples units of the class, the class's tickets
// rotate over those still short of them, so each agent earns a
// record before routing reads it. The same candidates, class and telemetry
// window always give the same choice. A candidate may be an agent with its
// model and effort (claude-code@sonnet): each pair is routed on its own
// record, by the same rule.

import type { RoutingConfig } from "../config/config-loader.ts";
import type { RoutingDecision } from "../types/generated/routing-decision.ts";
import type { Telemetry } from "./telemetry.ts";
import { candidateAgent } from "./candidate.ts";

export class RoutingConfigError extends Error {
  readonly failure_mode = "config.routing_invalid";
}

type Score = RoutingDecision["scores"][string];

// Band separating trusted agents (ranked by cost) from the rest (ranked by record); scores never cross it.
const TRUSTED_BAND = 1_000_000;
// Cents, so a cost difference of one cent still orders two trusted agents.
const CENTS = 100;
// Pass rate in basis points, less a hundredth per extra attempt: a surer, faster record ranks higher.
const RATE_POINTS = 10_000;
const ATTEMPT_POINTS = 100;

/**
 * Chooses the agent for one ticket and returns the routing.decided payload.
 * Throws RoutingConfigError when policy names no candidates.
 */
export function route(ticket: string, ticketClass: string, telemetry: Pick<Telemetry, "window" | "statistics">, policy: RoutingConfig): RoutingDecision {
  const candidates = policy.candidates;
  if (candidates.length === 0) throw new RoutingConfigError("factory.harness: auto needs routing.candidates — the agents routing may choose, in policy order");
  const windowDays = Math.max(0, (Date.parse(telemetry.window.until) - Date.parse(telemetry.window.since)) / 86_400_000);
  const scores: Record<string, Score> = {};
  // A candidate's record: the units asked for what it asks for (its key), read from telemetry kept by pair.
  const recordOf = (c: string) => telemetry.statistics.find((x) => x.candidate === (policy.keys?.[c] ?? c) && x.ticket_class === ticketClass);
  for (const agent of candidates) {
    const s = recordOf(agent);
    const cost = s?.cost_per_certified_usd ?? null;
    const trusted = s !== undefined && s.sample_size >= policy.min_samples && s.pass_rate >= policy.min_pass_rate && cost !== null
      && (policy.max_cost_per_certified_usd === undefined || cost <= policy.max_cost_per_certified_usd);
    const score = trusted
      ? TRUSTED_BAND - Math.round(cost * CENTS)
      : Math.round((s?.pass_rate ?? 0) * RATE_POINTS) - Math.round((s?.mean_attempts ?? 0) * ATTEMPT_POINTS);
    scores[agent] = { pass_rate: s?.pass_rate ?? 0, mean_attempts: s?.mean_attempts ?? 0, cost_per_certified_usd: cost ?? 0, recency_days: s?.recency_days ?? windowDays, score };
  }
  // Exploring: rotate over the candidates short of samples, keyed by how many units of the class were worked.
  const worked = (agent: string): number => recordOf(agent)?.sample_size ?? 0;
  const short = policy.explore ? candidates.filter((a) => worked(a) < policy.min_samples) : [];
  if (short.length > 0) {
    const units = candidates.reduce((n, a) => n + worked(a), 0);
    return {
      ticket, class: ticketClass,
      candidates: [candidates[0]!, ...candidates.slice(1)],
      ...chosen(short[units % short.length]!),
      scores,
      tie_broken_by_policy_order: false,
      telemetry_window: { since: telemetry.window.since, until: telemetry.window.until },
      exploration: true,
      samples_needed: Object.fromEntries(candidates.map((a) => [a, Math.max(0, policy.min_samples - worked(a))])),
    };
  }
  const best = Math.max(...candidates.map((a) => scores[a]!.score));
  const top = candidates.filter((a) => scores[a]!.score === best);
  return {
    ticket, class: ticketClass,
    candidates: [candidates[0]!, ...candidates.slice(1)],
    ...chosen(top[0]!),
    scores,
    tie_broken_by_policy_order: top.length > 1,
    telemetry_window: { since: telemetry.window.since, until: telemetry.window.until },
  };
}

/** The chosen candidate: `choice` is always its agent, and `candidate` names the pair when it is one. */
function chosen(id: string): Pick<RoutingDecision, "choice" | "candidate"> {
  const agent = candidateAgent(id) as RoutingDecision["choice"];
  return { choice: agent, ...(id !== agent ? { candidate: id } : {}) };
}

/** Whether a score is in the trusted band: the agent reliably certifies the class within the cost ceiling. */
export function trustedScore(score: number): boolean {
  return score >= TRUSTED_BAND / 2;
}

/** The one line a card and the Agents view show for a decision, from its own recorded inputs. */
export function routingReason(d: Pick<RoutingDecision, "class" | "choice" | "candidate" | "scores" | "tie_broken_by_policy_order" | "exploration" | "samples_needed">): string {
  const pick = d.candidate ?? d.choice;
  if (d.exploration) {
    const needed = d.samples_needed?.[pick] ?? 0;
    return `${pick}: exploring ${d.class}, taking turns until each agent has a record there (${pick} needs ${needed} more ${needed === 1 ? "unit" : "units"})`;
  }
  const s = d.scores[pick];
  const tie = d.tie_broken_by_policy_order ? "; policy order broke a tie" : "";
  if (!s || (s.pass_rate === 0 && s.mean_attempts === 0 && d.tie_broken_by_policy_order)) return `${pick}: first in policy order, no record on ${d.class} yet`;
  const pass = `${Math.round(s.pass_rate * 100)}% certified`;
  return trustedScore(s.score)
    ? `${pick}: cheapest that reliably certifies ${d.class} ($${s.cost_per_certified_usd.toFixed(2)} per change, ${pass})${tie}`
    : `${pick}: best record on ${d.class} (${pass}); no agent is trusted there yet${tie}`;
}
