// Continuous admission (FR-EXEC-01, Symphony SPEC.md §8): the
// line polls on its interval while units are in flight, so a ticket that
// becomes ready starts as soon as a slot is free, not when the pass that
// was running ends. Passes may overlap; what keeps them apart is this one
// record per line: the units a pass has taken and not finished, which no
// other pass dispatches, watches or calls stranded, and the line-wide
// factory.max_concurrent and slots every pass shares.

import { LineSlots, type SlotLimits } from "./slots.ts";

export class LineAdmission {
  private readonly claimed = new Set<string>();
  private readonly waiters: (() => void)[] = [];
  private running = 0;
  private limit = 1;
  private shared: { readonly key: string; readonly slots: LineSlots } | null = null;

  /** The units passes have taken and not finished. */
  get inFlight(): readonly string[] {
    return [...this.claimed];
  }

  has(unitId: string): boolean {
    return this.claimed.has(unitId);
  }

  /** Takes `unitId` for one pass; false when another pass already holds it. */
  claim(unitId: string): boolean {
    if (this.claimed.has(unitId)) return false;
    this.claimed.add(unitId);
    return true;
  }

  release(unitId: string): void {
    this.claimed.delete(unitId);
  }

  /**
   * The line's slots for `limits`, shared by every pass. Changed
   * limits (a policy change between passes) take effect once no unit holds
   * a slot under the old ones.
   */
  slotsFor(limits: SlotLimits): LineSlots {
    const key = JSON.stringify(limits);
    if (this.shared === null || (this.shared.key !== key && this.shared.slots.inFlight.length === 0)) this.shared = { key, slots: new LineSlots(limits) };
    return this.shared.slots;
  }

  /**
   * Runs `step` once fewer than `limit` steps of any pass are running
   * (factory.max_concurrent across the line), in the order asked. A waiter's
   * place is counted when it is granted, so two endings never over-admit.
   */
  async run<T>(limit: number, step: () => Promise<T>): Promise<T> {
    this.limit = Math.max(1, limit);
    if (this.running < this.limit && this.waiters.length === 0) this.running++;
    else await new Promise<void>((grant) => this.waiters.push(grant));
    try {
      return await step();
    } finally {
      this.running--;
      this.admitWaiting();
    }
  }

  private admitWaiting(): void {
    while (this.running < this.limit && this.waiters.length > 0) {
      this.running++;
      this.waiters.shift()!();
    }
  }
}
