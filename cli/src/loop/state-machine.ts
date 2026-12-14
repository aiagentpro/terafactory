// Unit and run state machines (W3-CORE-001, FR-RUN-01).
// Design: docs/design.md §7.3 (unit), §7.1/§7.5 (run).
//
// The state file is a projection of events, never the other way round
// (§7.3 invariants) — callers apply a transition, then persist the
// resulting event; this module only decides whether a transition is
// legal, it never touches disk.

import type { ActorKind, UnitState, RunTerminalState } from "../types/generated/vocabulary.ts";

export interface Writer {
  readonly kind: ActorKind;
  /** The specific module/service acting, e.g. "certifier", "release_service", "scheduler". */
  readonly component: string;
}

export class InvalidTransitionError extends Error {
  constructor(
    public readonly from: string,
    public readonly to: string,
    reason: string,
  ) {
    super(`invalid transition ${from} -> ${to}: ${reason}`);
    this.name = "InvalidTransitionError";
  }
}

// Ordinary forward edges, plus every edge leaving `halted` (§7.4,
// W3-CORE-007): a HALT can occur mid-pipeline at building, verifying,
// certified or releasing, and typed recovery re-enters at exactly that
// station (`resume`/`repair_environment`), re-plans it (`correct_input`
// -> planned), re-verifies it (`change_policy` -> building), or ends
// this revision (`supersede_revision` -> superseded). Every edge out of
// `halted` is gated to the recovery component (GUARDED_EDGES) — nothing
// else may move a unit out of `halted`.
//
// `queued -> verifying` is a second, distinct exception: how a
// `supersede_revision` recovery seeds the *new* revision's unit record
// directly at `verifying`, without walking it back through
// planned/building it doesn't need. Also recovery-gated.
const UNIT_TRANSITIONS: Record<UnitState, readonly UnitState[]> = {
  queued: ["planned", "halted", "verifying"],
  planned: ["building", "halted"],
  building: ["verifying", "halted", "superseded"],
  verifying: ["certified", "halted", "superseded"],
  certified: ["releasing", "halted", "superseded"],
  releasing: ["released", "halted", "superseded"],
  released: ["superseded"],
  halted: ["planned", "building", "verifying", "superseded"],
  superseded: [],
};

const UNIT_TERMINAL_STATES: ReadonlySet<UnitState> = new Set(["released", "superseded"]);

function edgeKey(from: UnitState, to: UnitState): string {
  return `${from}->${to}`;
}

// Specific edges only one writer component may take (§7.3 invariants,
// §7.4 for recovery edges) — keyed by edge, not just target, because
// e.g. `verifying` has two incoming edges with different owners
// (building->verifying is the ordinary unguarded flow; queued->verifying
// is the recovery-only seed edge).
const GUARDED_EDGES: Partial<Record<string, readonly string[]>> = {
  [edgeKey("verifying", "certified")]: ["certifier"],
  [edgeKey("releasing", "released")]: ["release_service"],
  [edgeKey("queued", "verifying")]: ["recovery"],
  [edgeKey("halted", "planned")]: ["recovery"],
  [edgeKey("halted", "building")]: ["recovery"],
  [edgeKey("halted", "verifying")]: ["recovery"],
  // A stopped unit whose pull request was merged outside the factory ends there too.
  [edgeKey("halted", "superseded")]: ["recovery", "merge_watch"],
  // An oversized ticket's unit is replaced by the child tickets it was split into.
  [edgeKey("building", "superseded")]: ["decomposition"],
};

export function isUnitTerminal(state: UnitState): boolean {
  return UNIT_TERMINAL_STATES.has(state);
}

export function canTransitionUnit(from: UnitState, to: UnitState): boolean {
  return UNIT_TRANSITIONS[from].includes(to);
}

/**
 * Validates a unit-state transition. Throws InvalidTransitionError if the
 * edge doesn't exist in the frozen state machine, or if this specific
 * edge is guarded and `writer.component` isn't the one module allowed to
 * take it. Returns `to` on success so callers can chain it directly into
 * the event they persist.
 */
export function transitionUnit(from: UnitState, to: UnitState, writer: Writer): UnitState {
  if (!canTransitionUnit(from, to)) {
    throw new InvalidTransitionError(from, to, `no such edge in the frozen unit state machine (design.md §7.3)`);
  }
  const allowed = GUARDED_EDGES[edgeKey(from, to)];
  if (allowed && !allowed.includes(writer.component)) {
    throw new InvalidTransitionError(
      from,
      to,
      `only the ${allowed.join(" or the ")} may take this edge, got writer.component=${writer.component}`,
    );
  }
  return to;
}

// ─── Run state machine (§7.1, §7.5) ────────────────────────────────────────
// A run has exactly two states: in_progress, then terminal exactly once
// with one of run_terminal_state's three values. There is no path back
// from terminal — a superseded/halted/released run's follow-up work is a
// new run, never a reopened one (run.schema.yaml's own status enum has no
// third value for this reason).

export type RunStatus = "in_progress" | "terminal";

export function canEndRun(status: RunStatus): boolean {
  return status === "in_progress";
}

export function endRun(status: RunStatus, terminalState: RunTerminalState): RunTerminalState {
  if (!canEndRun(status)) {
    throw new InvalidTransitionError(status, "terminal", "a run's terminal_state may be set exactly once");
  }
  return terminalState;
}
