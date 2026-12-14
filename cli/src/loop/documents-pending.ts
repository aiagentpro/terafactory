// What a change held by its compliance documents waits for: each
// control a pack proves by a document-current check, with what that check's
// evidence says the document needs and who does it. A change held only by
// these is built and checked; the card says which documents, never reading
// as a build failure. Read from the certifier's reasons and the evidence of
// the checks those controls name.

import { EvidenceStore } from "../evidence/store.ts";
import type { LoadedPack } from "../packs/load.ts";
import { lastEvidenceIds } from "./checks-unrun.ts";
import { readEventLog } from "./event-log.ts";
import { eventsPath } from "./run-registry.ts";

/** The document-current oracle's reasons a document holds a change for, and the act each asks. */
const ASKS: Readonly<Record<string, { readonly person: boolean; readonly words: (title: string, covers: string) => string }>> = {
  // A person's act on the Compliance page: the change itself is done.
  update_pending: { person: true, words: (t) => `${t}: its update for this change was not drafted; draft and confirm it on the Compliance page` },
  document_unconfirmed: { person: true, words: (t) => `${t}: confirm it on the Compliance page` },
  document_missing: { person: true, words: (t) => `${t}: it is missing; write it on the Compliance page` },
  // The change's own: it touched what the document covers and left the document as it was.
  document_not_updated: { person: false, words: (t, c) => `${t}: update it in the change${c ? `, since the change touched ${c}` : ""}` },
};

// Enough of the files a document covers to place it; the rest are in the evidence.
const COVERS_SHOWN = 3;

/** One check's latest evidence summary, as a document-current oracle writes it. */
export interface DocumentEvidence {
  readonly reason?: string;
  readonly document?: string;
  readonly covers_touched?: readonly string[];
}

export interface PendingDocument {
  readonly control_id: string;
  readonly reason: string;
  /** What to do, in a person's words. */
  readonly words: string;
  /** A person does it, on the Compliance page; otherwise the change must. */
  readonly person: boolean;
}

/**
 * For each control the reasons name as not proven that a pack proves by a
 * document check, what its document waits for; controls proven otherwise (a
 * sign-off, a declared check) are left out. `evidence` gives each check's
 * latest summary by gate id.
 */
export function pendingDocuments(reasons: readonly { readonly kind?: string; readonly control_id?: string }[], packs: readonly LoadedPack[], evidence: (gateId: string) => DocumentEvidence | undefined): PendingDocument[] {
  const out: PendingDocument[] = [];
  for (const r of reasons.filter((x) => x.kind === "control_not_proven" && x.control_id)) {
    for (const pack of packs) {
      const control = pack.controls.find((c) => c.control_id === r.control_id);
      for (const gate of control?.proven_by.checks ?? []) {
        const oracle = pack.oracles.find((o) => o.gate_id === gate && o.document !== undefined);
        const seen = oracle ? evidence(gate) : undefined;
        const ask = seen?.reason ? ASKS[seen.reason] : undefined;
        if (!oracle || !seen || !ask) continue;
        const title = pack.manifest.documents?.find((d) => d.id === (seen.document ?? oracle.document))?.title ?? (oracle.document ?? "").replaceAll("_", " ");
        const covers = (seen.covers_touched ?? []).slice(0, COVERS_SHOWN).join(", ");
        out.push({ control_id: r.control_id!, reason: seen.reason!, words: ask.words(title, covers), person: ask.person });
      }
    }
  }
  return out;
}

/** Whether every reason is a control whose document waits for a person, so the change itself is built and checked. */
export function heldOnlyByDocuments(reasons: readonly { readonly kind?: string; readonly control_id?: string }[], pending: readonly PendingDocument[]): boolean {
  if (reasons.length === 0 || reasons.some((r) => r.kind !== "control_not_proven")) return false;
  return reasons.every((r) => pending.some((p) => p.control_id === r.control_id && p.person));
}

/** What `unitId`'s last certification in `runDir` waits for of its documents, and whether nothing else holds it. */
export function documentsHolding(repoRoot: string, runDir: string, unitId: string, packs: readonly LoadedPack[]): { readonly pending: readonly PendingDocument[]; readonly only: boolean } {
  if (packs.length === 0) return { pending: [], only: false };
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  const reasons = (events.filter((e) => e.type === "certify.decided").at(-1)?.payload as { reasons?: { kind?: string; control_id?: string }[] } | undefined)?.reasons ?? [];
  if (!reasons.some((r) => r.kind === "control_not_proven")) return { pending: [], only: false };
  const recorded = lastEvidenceIds(events);
  const records = new Map(new EvidenceStore({ repoRoot }).listForUnit(unitId).map((r) => [r.evidence_id, r]));
  const pending = pendingDocuments(reasons, packs, (gate) => records.get(recorded.get(gate) ?? "")?.summary as DocumentEvidence | undefined);
  return { pending, only: heldOnlyByDocuments(reasons, pending) };
}
