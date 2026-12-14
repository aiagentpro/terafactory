// Keeping the tracker's own status in step with the factory (
// FR-INTAKE-03). WORKFLOW.md `tracker.status_map` names, per unit state, the
// tracker status the ticket should show (building → "In Progress",
// certified → "Done", …). On every write-back the ticket is moved there:
// kanban.md by moving the card to that section, a networked tracker through
// `tera_tracker_transition`. Unmapped states leave the ticket alone. A
// failure is a write-back error for the pass to report; it never blocks the
// unit.

import { join } from "node:path";
import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import type { UnitState } from "../types/generated/vocabulary.ts";
import { BacklogError, moveKanbanCard } from "./backlog.ts";
import { TrackerWriteBackError } from "./writeback.ts";

/** A unit state, or `merged`: the unit's work reached the default branch, by the factory or anyone else. */
export type TrackedState = UnitState | "merged";
export type StatusMap = Readonly<Partial<Record<TrackedState, string>>>;

export interface TrackerStatusSync {
  /** `kanban` for the account-free tracker, else the adapter impl. */
  readonly kind: string;
  readonly kanbanPath: string;
  readonly issueKey: string;
  readonly state: TrackedState;
  readonly statusMap: StatusMap;
  readonly repoRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly terafactoryRoot?: string;
}

// One adapter round trip per write-back; the tracker must not hold up the pass.
const TRANSITION_TIMEOUT_MS = 30_000;

/** Moves the ticket to the status mapped for `state`; returns that status, or null when unmapped. Throws TrackerWriteBackError. */
export async function syncTrackerStatus(s: TrackerStatusSync): Promise<string | null> {
  // A map with no `merged` shows a merged ticket where it showed a certified one.
  const target = s.statusMap[s.state] ?? (s.state === "merged" ? s.statusMap.certified : undefined);
  if (!target) return null;
  if (s.kind === "kanban") {
    try {
      moveKanbanCard(join(s.repoRoot, s.kanbanPath), s.issueKey, target);
      return target;
    } catch (err) {
      if (err instanceof BacklogError) throw new TrackerWriteBackError(`could not move ${s.issueKey} to ${target}: ${err.message}`);
      throw err;
    }
  }
  try {
    const r = await callAdapter({
      category: "tracker", impl: s.kind, fn: "tera_tracker_transition", args: [s.issueKey, target], repoRoot: s.repoRoot, timeoutMs: TRANSITION_TIMEOUT_MS,
      ...(s.env ? { env: s.env } : {}), ...(s.terafactoryRoot ? { terafactoryRoot: s.terafactoryRoot } : {}),
    });
    const body = r.parsed as { ok?: boolean; reason?: string; detail?: string } | undefined;
    if (body?.ok !== true) throw new TrackerWriteBackError(`${s.kind} did not move ${s.issueKey} to ${target}: ${redactText(body?.reason ?? body?.detail ?? "no response")}`);
    return target;
  } catch (err) {
    if (err instanceof AdapterError) throw new TrackerWriteBackError(`${s.kind} is unavailable: ${redactText(err.message)}`);
    throw err;
  }
}
