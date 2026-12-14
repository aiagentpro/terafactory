// Where a floor reads its events (design.md §8.2, §11.13): a
// project's run logs on disk (a Team Server, as before), or the hosted
// platform's database. The floor's views stay projections over events
// (ADR-051) either way; only where the events come from changes. `refresh`
// brings the source up to date before a request is answered, and the other
// calls read what it holds, so the floor's view code stays synchronous.

import { existsSync, statSync } from "node:fs";
import { listRuns, runEventsPath } from "../audit/event-chain.ts";
import { readEventLog } from "../loop/event-log.ts";
import { cachedEventLoader, factoryIndexFile } from "../readmodel/load.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";

export interface FloorEventSource {
  /** Catches up with what has been written since the last call. */
  refresh(): Promise<void>;
  /** Every run's events, runs in the order they were created, events in order within each. */
  all(): EventEnvelope[];
  /** One run's events, in order. */
  run(runId: string): EventEnvelope[];
  /** Changes whenever any run gains an event: what the floor's live stream watches. */
  signature(): string;
}

/** A project's run logs on disk, read incrementally. */
export function fileEventSource(consumerRoot: string): FloorEventSource {
  const load = cachedEventLoader();
  return {
    refresh: async () => undefined,
    all: () => load(consumerRoot),
    run: (runId) => readEventLog(runEventsPath(consumerRoot, runId)),
    signature: () => [factoryIndexFile(consumerRoot), ...listRuns(consumerRoot).map((id) => runEventsPath(consumerRoot, id))].map((f) => (existsSync(f) ? `${statSync(f).size}:${statSync(f).mtimeMs}` : "-")).join("|"),
  };
}
