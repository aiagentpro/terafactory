// Raising the limit a stopped unit hit, in place (AC2): the unit's
// card names the one limit its HALT names and the amount it would become, and
// one action saves that amount as a settings change. Which limit, and by how
// much, is decided here from the HALT and the settings in force, so the page
// shows the person exactly what a save will write and the server refuses any
// other amount.

import type { SettingsValues } from "./settings.ts";
import { MAX_USD_PER_TICKET } from "./settings.ts";

/** The ceiling Settings gives attempts per ticket. */
const MAX_ATTEMPTS = 20;
/** Attempts added: enough for a ticket that was close, never a doubling. */
const ATTEMPTS_STEP = 2;
/** A money, time or token limit grows by half, rounded up to a figure a person would write. */
const GROWTH = 1.5;
const MINUTES_STEP = 30;
const TOKENS_STEP = 100_000;
const USD_MIN_RAISE = 5;

export type RaisableLimit = "max_attempts" | "usd_per_ticket" | "max_runtime_minutes" | "max_tokens_per_run" | "max_cost_usd_per_run";

export interface LimitRaise {
  readonly key: RaisableLimit;
  /** Plain words for the limit: "Attempts per ticket". */
  readonly label: string;
  readonly unit: "attempts" | "dollars" | "minutes" | "tokens";
  readonly from: number;
  readonly to: number;
}

const roundUp = (n: number, step: number): number => Math.ceil(n / step) * step;

/** The limit a HALT names with the amount it would be raised to, or null when it names none this can raise. */
export function limitRaiseFor(halt: { readonly halt_code: string; readonly limit?: string | null; readonly loop_count?: number } | null | undefined, values: SettingsValues): LimitRaise | null {
  if (!halt) return null;
  if (halt.halt_code === "attempts_exhausted") {
    const from = values.max_attempts;
    // Already raised past what the unit used: Change policy is what is left to do, not another raise.
    if (halt.loop_count !== undefined && from > halt.loop_count) return null;
    return from >= MAX_ATTEMPTS ? null : { key: "max_attempts", label: "Attempts per ticket", unit: "attempts", from, to: Math.min(MAX_ATTEMPTS, from + ATTEMPTS_STEP) };
  }
  if (halt.halt_code !== "budget_exceeded") return null;
  const named = halt.limit ?? "";
  // A run limit raised past what the run spent (the HALT's own "245 of 240") is raised already.
  const spent = Number(/(\d+(?:\.\d+)?) of /.exec(named.replace(/[$,]/g, ""))?.[1]);
  const raisedAlready = (from: number): boolean => Number.isFinite(spent) && from > spent;
  if (/^Run time/i.test(named) && values.max_runtime_minutes !== undefined) {
    if (raisedAlready(values.max_runtime_minutes)) return null;
    return { key: "max_runtime_minutes", label: "Run time limit", unit: "minutes", from: values.max_runtime_minutes, to: roundUp(values.max_runtime_minutes * GROWTH, MINUTES_STEP) };
  }
  if (/^Run tokens/i.test(named) && values.max_tokens_per_run !== undefined) {
    if (raisedAlready(values.max_tokens_per_run)) return null;
    return { key: "max_tokens_per_run", label: "Run token limit", unit: "tokens", from: values.max_tokens_per_run, to: roundUp(values.max_tokens_per_run * GROWTH, TOKENS_STEP) };
  }
  if (/^Run cost/i.test(named) && values.max_cost_usd_per_run !== undefined) {
    const from = values.max_cost_usd_per_run;
    if (raisedAlready(from)) return null;
    return { key: "max_cost_usd_per_run", label: "Run cost limit", unit: "dollars", from, to: Math.max(from + USD_MIN_RAISE, Math.ceil(from * GROWTH)) };
  }
  if (named === "" || /^(Ticket|Spend|Cost)/i.test(named)) {
    const from = values.usd_per_ticket;
    const to = Math.min(MAX_USD_PER_TICKET, Math.max(from + USD_MIN_RAISE, Math.ceil(from * GROWTH)));
    return to > from ? { key: "usd_per_ticket", label: "Spend per ticket", unit: "dollars", from, to } : null;
  }
  return null;
}
