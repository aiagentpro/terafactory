// Sending waiting tickets to the factory: one after another
// through the same intake, so each is authorized and recorded as one, from the
// Backlog, a story's page or an epic's.

import { postAction } from "./api.ts";

export interface SentOutcome {
  readonly started: readonly string[];
  readonly drafting: readonly string[];
  /** Tickets whose criteria a person must write, with no agent to draft them. */
  readonly person: readonly string[];
  readonly failed: readonly string[];
}

/** What a send of several did, ticket by ticket. */
export function bulkSentText(o: SentOutcome): string {
  const sent = o.started.length + o.drafting.length;
  const parts = [`Sent ${sent} to the factory`];
  if (o.drafting.length > 0) parts.push(`${o.drafting.length} get their criteria drafted first`);
  if (o.person.length > 0) parts.push(`${o.person.join(", ")} need criteria written by a person: send ${o.person.length === 1 ? "it" : "each"} alone`);
  if (o.failed.length > 0) parts.push(`${o.failed.join(", ")} could not be sent: try ${o.failed.length === 1 ? "it" : "them"} again`);
  return `${parts.join(". ")}.`;
}

/** Sends `keys` in order, telling `onProgress` how many are done; resolves with what happened to each. */
export async function sendTickets(keys: readonly string[], onProgress: (done: number) => void = () => undefined): Promise<SentOutcome & { readonly failures: Readonly<Record<string, string>> }> {
  const outcome = { started: [] as string[], drafting: [] as string[], person: [] as string[], failed: [] as string[] };
  const failures: Record<string, string> = {};
  for (const [i, key] of keys.entries()) {
    onProgress(i);
    const r = await postAction({ kind: "intake", key });
    if (r.ok) (r.outcome === "drafting" ? outcome.drafting : outcome.started).push(key);
    else {
      (r.failure_mode === "control.no_drafting_agent" ? outcome.person : outcome.failed).push(key);
      failures[key] = r.detail;
    }
  }
  return { ...outcome, failures };
}
