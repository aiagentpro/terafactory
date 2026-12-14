// Whether a change held not certified was held only because its checks
// could not run where it ran: a tool the sandbox lacked, an
// install it refused, a host it could not reach. The change was not shown
// wrong, so the floor says so and offers checking it again first, not
// correcting the ticket. Read from the certifier's reasons and the evidence
// they name; any other reason (a failure, a control, a missing report)
// leaves the hold as it is.

import { EvidenceStore } from "../evidence/store.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import { readEventLog } from "./event-log.ts";
import { eventsPath } from "./run-registry.ts";

// The certifier's reasons that say a check decided nothing; every other kind is a finding about the change.
const UNDECIDED = new Set(["gate_inconclusive", "gate_not_run", "criterion_check_inconclusive", "criterion_check_not_run"]);
// What a check's record says when the machine, not the change, kept it from deciding: its environment, or a scanner's
// stale database or a base it could not scan, none of them the change's to fix.
const MACHINE_GATE = new Set(["environment_unavailable", "scanner_db_stale", "base_not_scanned"]);
// The same, per criterion of the inspector's hidden tests.
const MACHINE_CRITERION = new Set(["setup_failed", "tool_missing", "dependency_missing", "host_unreachable", "timed_out", "base_not_run", "stack_unsupported"]);

interface Reason {
  readonly kind?: string;
  readonly gate_id?: string;
  readonly ac_id?: string;
}

/** Whether `unitId`'s last certification in `runDir` was held only by checks the machine kept from deciding. */
export function checksUnrun(repoRoot: string, runDir: string, unitId: string): boolean {
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  const reasons = ((events.filter((e) => e.type === "certify.decided").at(-1)?.payload as { reasons?: Reason[] } | undefined)?.reasons ?? []);
  if (reasons.length === 0 || !reasons.every((r) => UNDECIDED.has(r.kind ?? "") && r.gate_id)) return false;
  const recorded = lastEvidenceIds(events);
  const ids = new Set(reasons.map((r) => recorded.get(r.gate_id!)).filter((x): x is string => x !== undefined));
  const records = new Map(new EvidenceStore({ repoRoot }).listForUnit(unitId).filter((r) => ids.has(r.evidence_id)).map((r) => [r.gate_id, r]));
  return reasons.every((r) => machineKept(records.get(r.gate_id!), r.ac_id));
}

/** Each gate's last evidence id among `events`, as the certifier read it. */
export function lastEvidenceIds(events: readonly { readonly type: string; readonly payload: unknown }[]): Map<string, string> {
  const recorded = new Map<string, string>();
  for (const e of events.filter((x) => x.type === "gate.finished")) {
    const p = e.payload as { gate_id?: string; evidence_id?: string };
    if (p.gate_id && p.evidence_id) recorded.set(p.gate_id, p.evidence_id);
  }
  return recorded;
}

/** Whether `record` (for criterion `acId`, when one is named) was kept from deciding by the machine. */
export function machineKept(record: EvidenceRecord | undefined, acId: string | undefined): boolean {
  if (!record || record.outcome === "PASS" || (record.outcome === "FAIL" && acId === undefined)) return false;
  const summary = record.summary as { reason?: string; criteria?: { ac_id: string; outcome?: string; reason?: string }[] } | undefined;
  // The hidden tests' gate as a whole is the machine's when every criterion it left undecided was, and none failed.
  const undecided = (summary?.criteria ?? []).filter((c) => c.outcome !== "PASS");
  if (acId === undefined) return (summary?.reason !== undefined && MACHINE_GATE.has(summary.reason)) || (undecided.length > 0 && undecided.every((c) => c.reason !== undefined && MACHINE_CRITERION.has(c.reason)));
  const criterion = summary?.criteria?.find((c) => c.ac_id === acId);
  return criterion?.reason !== undefined && MACHINE_CRITERION.has(criterion.reason);
}
