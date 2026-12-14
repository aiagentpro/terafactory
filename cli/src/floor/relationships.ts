// Who a run belongs to, for one viewer (W7-AUTH-005, design.md §13.3).
// The matrix's own, assigned and relevant words grant only on recorded
// facts: the requester and assignees intake recorded (tracker names,
// matched through membership aliases) and the gates a QA lead owns. The
// reviewer's revision relationship needs the review adapter category,
// which is not built, so it is never granted yet.

import type { FactoryState } from "../types/generated/factory-state.ts";
import type { Identity } from "./auth.ts";
import type { Subject } from "./authz.ts";

/** Tracker names compare without case: trackers disagree on the case of emails and logins. */
export function isMe(who: Pick<Identity, "id" | "aliases">, name: string | null | undefined): boolean {
  if (!name) return false;
  const n = name.toLowerCase();
  return who.id.toLowerCase() === n || (who.aliases ?? []).some((a) => a.toLowerCase() === n);
}

/** Gate ids per run, computed once per folded state: a floor asks for every run's subject on every request. */
const gatesByRun = new WeakMap<FactoryState, ReadonlyMap<string, ReadonlySet<string>>>();

function runGates(state: FactoryState): ReadonlyMap<string, ReadonlySet<string>> {
  let m = gatesByRun.get(state);
  if (!m) {
    const built = new Map<string, Set<string>>();
    for (const u of Object.values(state.units)) {
      const set = built.get(u.run_id) ?? new Set<string>();
      for (const g of Object.keys(u.gates ?? {})) set.add(g);
      built.set(u.run_id, set);
    }
    m = built;
    gatesByRun.set(state, m);
  }
  return m;
}

// A certified change's certificate is signed history even before any release; superseded work is closed.
const SETTLED_UNIT_STATES: ReadonlySet<string> = new Set(["certified", "releasing", "released", "superseded"]);

/**
 * Whether a run is history an auditor may read (the `historical` grant):
 * it has ended, or every one of its units is certified, released or
 * superseded. A halted or still-working unit keeps the run open.
 */
export function runSettled(state: FactoryState, runId: string): boolean {
  const run = state.runs[runId];
  if (!run) return false;
  if (run.status === "terminal") return true;
  const units = Object.values(state.units).filter((u) => u.run_id === runId);
  return units.length > 0 && units.every((u) => SETTLED_UNIT_STATES.has(u.state));
}

/** The authorization subject for `runId` as `who` sees it: settled or not, and each relationship that is on record. */
export function subjectFor(who: Pick<Identity, "id" | "aliases" | "owns_checks">, state: FactoryState, runId: string): Subject {
  const run = state.runs[runId];
  const owned = who.owns_checks ?? [];
  const relevant = owned.includes("*") || (owned.length > 0 && owned.some((g) => runGates(state).get(runId)?.has(g) === true));
  return {
    runSettled: runSettled(state, runId),
    own: isMe(who, run?.requester),
    assigned: (run?.assignees ?? []).some((a) => isMe(who, a)),
    relevant,
    revision: false,
  };
}
