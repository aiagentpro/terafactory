// The tracker adapter interface (W3-CORE-003/004). Normative source:
// openai/symphony SPEC.md §11 (Issue Tracker Integration Contract) — a
// deliberately small read kernel, exactly the two REQUIRED operations,
// nothing else. The orchestrator never inspects provider payloads or
// branches on provider-specific semantics (§11.2); it only ever sees
// normalized Issue records (§4.1.1, cli/src/loop/workflow.ts).

import type { Issue } from "./workflow.ts";

export interface TrackerAdapter {
  /**
   * Returns normalized issues in the configured scope whose (case-
   * insensitive) state is one of `states`. An empty list MUST return an
   * empty result without a provider request (§11.1). Individually
   * malformed provider records MAY be omitted (logged), never thrown.
   */
  fetchIssuesByStates(states: readonly string[]): Promise<Issue[]>;

  /**
   * Returns current normalized snapshots for the given opaque dispatch
   * ids. An empty list MUST return an empty result without a provider
   * request. An id no longer visible in scope is omitted (§11.1) — that
   * is a normal outcome. A requested id whose record is malformed MUST
   * fail the whole call (§11.3) — unlike fetchIssuesByStates, silent
   * omission here would be meaningful and wrong.
   */
  fetchIssuesByIds(ids: readonly string[]): Promise<Issue[]>;
}

export class MalformedTrackerRecordError extends Error {
  constructor(source: string, detail: string) {
    super(`malformed tracker record in ${source}: ${detail}`);
    this.name = "MalformedTrackerRecordError";
  }
}
