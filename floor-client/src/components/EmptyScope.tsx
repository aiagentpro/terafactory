// What a signed-in person sees when none of the floor's work is theirs to see
// (FR-FLOOR-03): why, and what would bring work into their view,
// per role, instead of a flat denial. The server still refuses the data
// (ADR-048); this only explains the refusal.

import type { JSX } from "preact";
import type { Persona } from "../../../cli/src/types/generated/vocabulary.ts";

const WHY: Readonly<Partial<Record<string, { readonly why: string; readonly next: string }>>> & Readonly<Record<Persona, { readonly why: string; readonly next: string }>> = {
  stakeholder: { why: "Nothing you asked for is on the line yet.", next: "Tickets you report in the tracker, and work you add from the floor, appear here as soon as the factory takes them in." },
  product_owner: { why: "Nothing is on the line yet.", next: "Send a ticket from the backlog, or add work from the board." },
  engineer: { why: "No unit is assigned to you yet.", next: "Units of your projects appear here, with their checks, transcript and diff." },
  reviewer: { why: "No revision is waiting for your review.", next: "Open a revision from its pull request's terafactory check, or from a link someone sends you: /views/reviewer?unit=<id>." },
  qa: { why: "No unit has a check you own.", next: "Units with a check listed under your owns_checks under People appear here." },
  engineering_lead: { why: "Nothing is on the line yet.", next: "Assign a ticket to terafactory in the tracker, or add work from the board." },
  delivery_lead: { why: "Nothing is on the line yet.", next: "Send a ticket from the backlog, or ask a Product Owner to add work." },
  executive: { why: "There is nothing to count yet.", next: "Throughput and cost appear once the factory certifies its first change." },
  auditor: { why: "No run has ended yet.", next: "Ended runs and signed certificates appear in History as they settle." },
  admin: { why: "Admin manages people, connections and credentials, not the work itself.", next: "Give yourself a delivery role under People to see the floor." },
};

/** The explanation for `roles`, one line per role the person holds; a person with no role is told to ask for one. */
export function EmptyScope({ roles }: { roles: readonly Persona[] }): JSX.Element {
  if (roles.length === 0) {
    return <section class="notice empty-scope" role="status"><p>Your sign-in has no role on this floor.</p><p class="muted">Ask the floor's Admin to add you to its identity settings with the roles you need.</p></section>;
  }
  return (
    <section class="notice empty-scope" role="status">
      {roles.filter((r) => WHY[r] !== undefined).map((r) => (
        <div key={r} class="empty-scope__role">
          <p><strong>{WHY[r]!.why}</strong></p>
          <p class="muted">{WHY[r]!.next}</p>
        </div>
      ))}
    </section>
  );
}
