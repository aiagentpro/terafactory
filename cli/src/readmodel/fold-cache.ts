// The floor's fold, kept between requests. The fold is pure in the
// events, the options and the clock; the events change only when something is
// appended, and the clock only moves windows ("today") and the projection's
// age. So a request within FOLD_MAX_AGE_MS of a fold of the same events reuses
// it, with the age brought forward, instead of folding the whole history
// again for every click.

import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import { projectFactoryState, type ProjectOptions } from "./project.ts";

/** How far a reused fold's rolling windows may lag the clock; a day's count moves by an event at most. */
export const FOLD_MAX_AGE_MS = 5_000;

interface Held {
  readonly signature: string;
  readonly at: number;
  readonly state: FactoryState;
}

/** A fold with a memory of the last one; one per floor server. */
export function foldCache(maxAgeMs: number = FOLD_MAX_AGE_MS): (events: readonly EventEnvelope[], opts: ProjectOptions) => FactoryState {
  let held: Held | undefined;
  return (events, opts) => {
    const last = events.at(-1);
    const signature = `${events.length}|${last?.event_id ?? ""}|${JSON.stringify(opts.wipLimits ?? null)}`;
    const now = opts.now.getTime();
    if (held && held.signature === signature && now >= held.at && now - held.at < maxAgeMs) {
      const elapsed = now - held.at;
      return { ...held.state, projection: { ...held.state.projection, age_ms: held.state.projection.age_ms + elapsed } };
    }
    const state = projectFactoryState(events, opts);
    held = { signature, at: now, state };
    return state;
  };
}
