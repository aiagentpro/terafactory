// Cost for every agent (FR-ROUTE-01, design.md §11.8): a session
// that reports tokens and no dollars is priced from policy's rate card
// (factory.rate_card) and marked usd_source rate_card, so cost per certified
// change compares across agents without priced dollars ever reading as
// reported. Prices come only from policy: there is no default card.

import type { HarnessClientResult } from "../types/generated/harness-result.ts";
import type { AgentId, UsdSource } from "../types/generated/vocabulary.ts";

/** One price in `factory.rate_card`: an agent's, or one model's of that agent. */
export interface RateCardEntry {
  readonly agent: AgentId;
  readonly model?: string;
  readonly usd_per_million_input: number;
  readonly usd_per_million_output: number;
}
export type RateCard = readonly RateCardEntry[];

interface Cost {
  readonly tokens_in: number;
  readonly tokens_out: number;
  readonly usd: number;
  readonly usd_reported?: boolean;
  readonly usd_source?: UsdSource;
}

// Rate cards quote dollars per million tokens.
const TOKENS_PER_MILLION = 1_000_000;

type RecordedCost = Partial<Pick<Cost, "usd" | "usd_reported" | "usd_source">>;

// A cost written before usd_reported existed counts as reported when it states dollars.
const reportsUsd = (c: RecordedCost): boolean => c.usd_reported ?? (c.usd ?? 0) > 0;

/** The card's price for the agent on the model: the model's own entry, else the agent's entry naming no model. */
export function rateFor(card: RateCard, agent: string, model?: string): RateCardEntry | undefined {
  return (model !== undefined ? card.find((r) => r.agent === agent && r.model === model) : undefined) ?? card.find((r) => r.agent === agent && r.model === undefined);
}

/**
 * The cost as the loop records it. Dollars the agent reported win and are
 * marked reported; else tokens are priced when the card has the agent; else
 * the cost is returned as it came, not reported.
 */
export function priceCost<C extends Cost>(cost: C, card: RateCard, agent?: string, model?: string): C {
  if (reportsUsd(cost)) return { ...cost, usd_source: "reported" };
  const rate = agent !== undefined ? rateFor(card, agent, model) : undefined;
  if (!rate || cost.tokens_in + cost.tokens_out === 0) return cost;
  const usd = (cost.tokens_in * rate.usd_per_million_input + cost.tokens_out * rate.usd_per_million_output) / TOKENS_PER_MILLION;
  return { ...cost, usd: Math.round(usd * 1e6) / 1e6, usd_reported: false, usd_source: "rate_card" };
}

/** A session's result with its cost priced: for the agent it names, else the one policy ran, on the model it reported, else the one asked. */
export function pricedResult(result: HarnessClientResult, card: RateCard, agent?: string): HarnessClientResult {
  return { ...result, cost: priceCost(result.cost, card, result.agent ?? agent, result.model?.name ?? result.model_asked?.name) };
}

/** Where a recorded cost's dollars came from; null when none are known. */
export function usdSourceOf(cost: RecordedCost | undefined): UsdSource | null {
  if (!cost) return null;
  return cost.usd_source ?? (reportsUsd(cost) ? "reported" : null);
}

/** The source of a sum of costs: null unless every one's dollars are known, rate_card when any was priced. */
export function combinedSource(sources: readonly (UsdSource | null)[]): UsdSource | null {
  if (sources.length === 0 || sources.includes(null)) return null;
  return sources.includes("rate_card") ? "rate_card" : "reported";
}
