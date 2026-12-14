// Finishing a ticket's acceptance criteria by hand (design.md
// §13.5). A ticket sent to the factory has its criteria drafted in the
// background and taken as drafted; a person is asked only when no agent is
// chosen, drafting failed, or the draft left out a criterion the ticket
// states. Nothing is built until they are approved here.

import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { postAction, type ActionResult } from "../api.ts";
import { CriteriaEditor, intakeRequest, newCriterion, type CriterionDraft } from "./Controls.tsx";

export interface CriteriaStart {
  readonly criteria: readonly CriterionDraft[];
  readonly draftedBy: string | null;
  /** Why a person is asked. */
  readonly note: string;
}

export function CriteriaReview({ ticketKey, title, onDone, onCancel, initial, proofCheck = "" }: { ticketKey: string; title: string; onDone: (result: ActionResult) => void; onCancel: () => void; initial: CriteriaStart; proofCheck?: string }): JSX.Element {
  const [note, setNote] = useState<string>(initial.note);
  const [sending, setSending] = useState(false);
  const [criteria, setCriteria] = useState<readonly CriterionDraft[]>(initial.criteria.length > 0 ? initial.criteria : [newCriterion(proofCheck)]);
  const take = async (): Promise<void> => {
    setSending(true);
    const typed = intakeRequest(title, "", criteria);
    const r = await postAction({ kind: "intake", key: ticketKey, ...(typed && "criteria" in typed && typed.criteria ? { criteria: typed.criteria, drafted_by: initial.draftedBy } : {}) });
    setSending(false);
    if (!r.ok) return setNote(r.detail);
    onDone(r);
  };
  const complete = criteria.some((c) => c.given.trim() && c.when.trim() && c.then.trim() && c.check.trim());
  return (
    <div class="search-backdrop">
      <section class="criteria-review" role="dialog" aria-modal="true" aria-labelledby="criteria-review-title">
        <h2 id="criteria-review-title">{`What done means for ${ticketKey}`}</h2>
        <p class="criteria-review__ticket">{title}</p>
        <p class="muted">{initial.draftedBy ? `Drafted by ${initial.draftedBy}. ` : ""}The change is certified only when each criterion is proven by the test it names. Keep every criterion the ticket states, then approve; nothing is built before you do.</p>
        <p class="notice connection__status--bad" role="alert">{note}</p>
        <CriteriaEditor criteria={criteria} onChange={setCriteria} idPrefix="Criterion" proofCheck={proofCheck} />
        <div class="add-work__actions">
          <button type="button" class="action__button action__button--primary" disabled={sending || !complete} onClick={() => void take()}>{sending ? "Starting…" : "Approve and start"}</button>
          <button type="button" class="link-button" onClick={onCancel}>Cancel</button>
        </div>
      </section>
    </div>
  );
}
