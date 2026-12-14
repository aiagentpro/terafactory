// Backlog tickets whose acceptance criteria are being drafted in the
// background as they are sent to the factory. The ticket stays in
// its backlog state in the tracker until the draft is approved and it is
// taken, so nothing here is lifecycle state: a floor that restarts mid-draft
// forgets the job and the ticket is simply still waiting to be sent again.

import type { WorkCriterion } from "../services/control.ts";

export type IntakeDraft =
  | { readonly kind: "drafting"; readonly since: string; readonly by: string }
  /** The draft fell short or the take was refused: a person finishes it, from `criteria` when there was a draft. */
  | { readonly kind: "failed"; readonly detail: string; readonly criteria: readonly WorkCriterion[]; readonly drafted_by: string | null };

/** What the job came to: taken, or why not with whatever draft there was. */
export type DraftJobResult = { readonly ok: true } | { readonly ok: false; readonly detail: string; readonly criteria?: readonly WorkCriterion[]; readonly drafted_by?: string };

export class IntakeDrafts {
  private readonly jobs = new Map<string, IntakeDraft>();

  get(key: string): IntakeDraft | undefined {
    return this.jobs.get(key);
  }

  /** Forgets `key`: taken with criteria a person approved. */
  clear(key: string): void {
    this.jobs.delete(key);
  }

  /**
   * Runs `job` for `key` unless one is already drafting it; returns whether
   * it started. A job that throws is recorded as failed with its message, so
   * the person sees why instead of a card that drafts forever.
   */
  start(key: string, by: string, now: Date, job: () => Promise<DraftJobResult>): boolean {
    if (this.jobs.get(key)?.kind === "drafting") return false;
    this.jobs.set(key, { kind: "drafting", since: now.toISOString(), by });
    const settle = (r: DraftJobResult): void => {
      if (r.ok) this.jobs.delete(key);
      else this.jobs.set(key, { kind: "failed", detail: r.detail, criteria: r.criteria ?? [], drafted_by: r.drafted_by ?? null });
    };
    void job().then(settle, (err: unknown) => settle({ ok: false, detail: err instanceof Error ? err.message : String(err) }));
    return true;
  }
}
