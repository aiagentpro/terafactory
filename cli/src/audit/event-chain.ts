// Audit-chain verification and export (W12-AUDIT-001, FR-AUDIT-01,
// design.md §14.5). A run's event log is the audit trail: every event —
// unit, gate, evidence, certify, merge, release, operator, policy — is
// hash-chained per run, and the head file anchors its tail. Verification
// recomputes every link and reports deletion, insertion and mutation
// anywhere, including at either end.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import { computeContentHash, eventLogLockPath, headPath, type ChainHead } from "../loop/event-log.ts";
import { withFileLock } from "../runtime/file-lock.ts";
import { eventsPath } from "../loop/run-registry.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { verifyChain } from "./chain-verifier.ts";

export type ChainBreakKind = "mutation" | "insertion" | "deletion" | "unparseable" | "head_missing";

export interface ChainBreak {
  readonly kind: ChainBreakKind;
  /** 1-based line in events.jsonl; 0 for a break at the head anchor. */
  readonly line: number;
  readonly detail: string;
}

export interface ChainVerification {
  readonly ok: boolean;
  readonly events: number;
  readonly breaks: readonly ChainBreak[];
  /** A final line cut short by a crash mid-append: the event never happened, and the head never counted it. */
  readonly truncatedTail: boolean;
}

function parseLines(raw: string): { events: (EventEnvelope | undefined)[]; truncatedTail: boolean } {
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const events = lines.map((line) => {
    try {
      return JSON.parse(line) as EventEnvelope;
    } catch {
      return undefined;
    }
  });
  const truncatedTail = events.length > 0 && events.at(-1) === undefined && !raw.endsWith("\n");
  if (truncatedTail) events.pop();
  return { events, truncatedTail };
}

function readSnapshot(path: string): { readonly raw: string; readonly headRaw: string | undefined } {
  const hp = headPath(path);
  return { raw: readFileSync(path, "utf8"), headRaw: existsSync(hp) ? readFileSync(hp, "utf8") : undefined };
}

/**
 * Verifies one event log: each event's content_hash recomputes, each
 * prev_hash names the previous event's content_hash (null for the first),
 * and the head anchor matches the last event and the count. A broken link
 * is an insertion when a neighbour links across the unlinked event,
 * otherwise a deletion before it.
 */
export function verifyEventChain(path: string): ChainVerification {
  // Under the writers' lock: an append between reading the log and its head would look like a deletion or an insertion.
  const snapshot = existsSync(path) ? withFileLock(eventLogLockPath(path), () => readSnapshot(path)) : { raw: "", headRaw: undefined };
  const { events, truncatedTail } = parseLines(snapshot.raw);
  const breaks: ChainBreak[] = [];
  const hashOf = (e: EventEnvelope | undefined) => e?.content_hash ?? null;

  events.forEach((event, i) => {
    const line = i + 1;
    if (!event) {
      breaks.push({ kind: "unparseable", line, detail: "not valid JSON" });
      return;
    }
    const { content_hash, ...unhashed } = event;
    if (content_hash !== computeContentHash(unhashed)) {
      breaks.push({ kind: "mutation", line, detail: `content_hash ${content_hash} does not match the event (type ${event.type})` });
    }
    const expectedPrev = i === 0 ? null : hashOf(events[i - 1]);
    const prev = event.prev_hash ?? null;
    if (prev !== expectedPrev) {
      const next = events[i + 1];
      if (i >= 2 && prev !== null && prev === hashOf(events[i - 2])) {
        // This event links past its predecessor: the predecessor was inserted.
        breaks.push({ kind: "insertion", line: i, detail: `event ${events[i - 1]?.event_id ?? "?"} is not linked from the chain; ${event.event_id} links across it` });
      } else if (next !== undefined && (next.prev_hash ?? null) === expectedPrev) {
        breaks.push({ kind: "insertion", line, detail: `event ${event.event_id} is not linked from its predecessor, and its successor links across it` });
      } else {
        breaks.push({ kind: "deletion", line, detail: `event ${event.event_id} links to ${prev ?? "genesis"}, not its predecessor ${expectedPrev ?? "genesis"}` });
      }
    }
  });

  if (events.length > 0 && snapshot.headRaw === undefined) {
    breaks.push({ kind: "head_missing", line: 0, detail: "the chain's head anchor is missing" });
  } else if (snapshot.headRaw !== undefined) {
    let head: ChainHead | undefined;
    try {
      head = JSON.parse(snapshot.headRaw) as ChainHead;
    } catch {
      breaks.push({ kind: "head_missing", line: 0, detail: "the chain's head anchor is not valid JSON" });
    }
    if (head) {
      const last = hashOf(events.at(-1));
      if (head.count > events.length) breaks.push({ kind: "deletion", line: 0, detail: `head records ${head.count} events, the log holds ${events.length}` });
      else if (head.count < events.length) breaks.push({ kind: "insertion", line: 0, detail: `head records ${head.count} events, the log holds ${events.length}` });
      else if (head.content_hash !== last) breaks.push({ kind: "mutation", line: 0, detail: `head names ${head.content_hash}, the last event is ${last}` });
    }
  }
  return { ok: breaks.length === 0, events: events.length, breaks, truncatedTail };
}

/** Run ids with an event log under `.terafactory/runtime/runs/`, sorted. */
export function listRuns(consumerRoot: string): string[] {
  const dir = join(runtimeDir(consumerRoot), "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((id) => statSync(join(dir, id)).isDirectory() && existsSync(eventsPath(join(dir, id)))).sort();
}

export function runEventsPath(consumerRoot: string, runId: string): string {
  return eventsPath(join(runtimeDir(consumerRoot), "runs", runId));
}

/** The run's events as JSON lines for a SIEM, oldest first, exactly as chained (each line carries prev_hash and content_hash). */
export function exportRunJsonl(consumerRoot: string, runId: string): string {
  const { events } = parseLines(readFileSync(runEventsPath(consumerRoot, runId), "utf8"));
  return events.filter((e): e is EventEnvelope => e !== undefined).map((e) => `${JSON.stringify(e)}\n`).join("");
}

/** Runs whose last event is older than `retentionDays` and which reached a terminal state (run.terminal) — candidates for rotation. */
export function expiredRuns(consumerRoot: string, retentionDays: number, now: Date): string[] {
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  return listRuns(consumerRoot).filter((runId) => {
    const { events } = parseLines(readFileSync(runEventsPath(consumerRoot, runId), "utf8"));
    const complete = events.filter((e): e is EventEnvelope => e !== undefined);
    const last = complete.at(-1);
    return last !== undefined && complete.some((e) => e.type === "run.terminal") && Date.parse(last.ts) < cutoff;
  });
}

export class AuditChainBrokenError extends Error {
  readonly failure_mode = "audit.chain_broken";
  constructor(readonly broken: readonly string[]) {
    super(`audit chain broken: ${broken.join("; ")} — run \`terafactory audit verify\` and investigate before the loop runs again`);
    this.name = "AuditChainBrokenError";
  }
}

/**
 * The loop-start check (guardrails.md §5): every run's event chain and the
 * halt-log chain must verify. Throws AuditChainBrokenError naming each
 * broken chain; the loop does not run on a tampered trail.
 */
export function assertAuditChainsIntact(consumerRoot: string): void {
  const broken: string[] = [];
  for (const runId of listRuns(consumerRoot)) {
    const v = verifyEventChain(runEventsPath(consumerRoot, runId));
    if (!v.ok) broken.push(`run ${runId} (${[...new Set(v.breaks.map((b) => b.kind))].join(", ")})`);
  }
  const halt = verifyChain(consumerRoot);
  if (halt.status !== "ok" && halt.status !== "no-chain") broken.push(`halt log (${halt.status})`);
  if (broken.length > 0) throw new AuditChainBrokenError(broken);
}
