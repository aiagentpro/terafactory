// The line's slots (FR-SCHED-01, PRD §7.2): how many units may be
// building at once, per station, per agent and per runner, held across
// every ticket a pass runs. Each unit takes a slot before its agent starts
// and gives it back when its building ends, so wip_limits and
// runner.max_concurrent hold however many tickets run in parallel. Waiters
// are granted in the order they asked as slots free.

export interface SlotLimits {
  /** wip_limits.per_station: only building holds a slot, as the scheduler counts it. */
  readonly perStation: Readonly<Record<string, number>>;
  /** wip_limits.per_harness, by agent id. */
  readonly perHarness: Readonly<Record<string, number>>;
  /** runner.max_concurrent, by runner kind. */
  readonly perRunner: Readonly<Record<string, number>>;
}

export interface SlotClaim {
  readonly unitId: string;
  readonly harness: string;
  readonly runner: string;
}

/** What a unit waits for, in words, while its slot is not free. */
export type SlotWait = { readonly limit: "station" | "harness" | "runner"; readonly key: string; readonly max: number };

const BUILDING = "building";

export class LineSlots {
  private readonly held = new Map<string, SlotClaim>();
  private readonly queue: { readonly claim: SlotClaim; readonly grant: () => void }[] = [];

  constructor(private readonly limits: SlotLimits) {}

  /** Units holding a slot now. */
  get inFlight(): readonly string[] {
    return [...this.held.keys()];
  }

  /** The first limit `claim` would exceed now, or null when it may start. */
  blockedBy(claim: SlotClaim): SlotWait | null {
    const all = [...this.held.values()];
    const count = (pick: (c: SlotClaim) => boolean): number => all.filter(pick).length;
    const station = this.limits.perStation[BUILDING];
    if (station !== undefined && all.length >= station) return { limit: "station", key: BUILDING, max: station };
    const harness = this.limits.perHarness[claim.harness];
    if (harness !== undefined && count((c) => c.harness === claim.harness) >= harness) return { limit: "harness", key: claim.harness, max: harness };
    const runner = this.limits.perRunner[claim.runner];
    if (runner !== undefined && count((c) => c.runner === claim.runner) >= runner) return { limit: "runner", key: claim.runner, max: runner };
    return null;
  }

  /**
   * Takes a slot for `claim`, waiting while a limit is reached; `onWait` is
   * told once what it waits for. Resolves to the function that gives the
   * slot back, which is safe to call more than once.
   */
  async acquire(claim: SlotClaim, onWait?: (wait: SlotWait) => void): Promise<() => void> {
    const wait = this.blockedBy(claim);
    if (wait !== null) {
      onWait?.(wait);
      await new Promise<void>((grant) => this.queue.push({ claim, grant }));
    }
    this.held.set(claim.unitId, claim);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held.delete(claim.unitId);
      this.admitWaiting();
    };
  }

  /** Grants every queued claim that fits now, in order; one that does not fit holds its place. */
  private admitWaiting(): void {
    for (let i = 0; i < this.queue.length; ) {
      const next = this.queue[i]!;
      if (this.blockedBy(next.claim) === null) {
        this.queue.splice(i, 1);
        // Held before the waiter resumes, so the next waiter is judged with it counted.
        this.held.set(next.claim.unitId, next.claim);
        next.grant();
      } else i++;
    }
  }
}
