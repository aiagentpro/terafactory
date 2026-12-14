// Append-only, hash-chained event log (W3-CORE-008, design.md §8.2, §14.5,
// §19.5). This is the source of truth run.yaml/units/*.yaml are projected
// from (§7.5) — never write those projections directly.
//
// Crash safety: a write is one `appendFileSync` call of one JSON line. If
// the process is killed mid-write, the log's last line may be truncated;
// `readEventLog` detects and discards a truncated *final* line (the event
// never happened) while treating a parse failure anywhere else as real
// corruption (matches the halt-log chain's tamper-detection posture,
// cli/src/audit/chain-verifier.ts).

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock } from "../runtime/file-lock.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";
import { redactDeep } from "../harness/redaction.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import { contractValidator, describeContractErrors, type ContractValidator } from "../schema/contracts.ts";

export type NewEvent = Omit<EventEnvelope, "prev_hash" | "content_hash">;

export class CorruptEventLogError extends Error {
  constructor(path: string, lineNo: number) {
    super(`event log ${path} is corrupt: line ${lineNo} is not valid JSON and is not the final line`);
    this.name = "CorruptEventLogError";
  }
}

/** An event that fails the envelope or its type's payload contract; nothing is appended (FR-EVENT-01, guardrails.md §3). */
export class InvalidEventError extends Error {
  readonly failure_mode = "audit.invalid_event";
  constructor(
    message: string,
    readonly trace_id: string | undefined,
    readonly run_id: string | undefined,
    readonly unit_id: string | undefined,
    readonly event_type: string | undefined,
  ) {
    super(message);
    this.name = "InvalidEventError";
  }
}

/** The per-type payload contract for an event type: `certify.decided` → `events/certify-decided.schema.yaml`. */
export function payloadContract(type: string): string {
  return `events/${type.replace(/[._]/g, "-")}.schema.yaml`;
}

/**
 * Throws InvalidEventError unless `event` satisfies the envelope and its
 * type has a registered payload schema that the payload satisfies. A type
 * with no schema is untyped and rejected: producers add the schema first.
 */
export function validateEvent(event: unknown, validator: ContractValidator = contractValidator()): asserts event is EventEnvelope {
  const e = (typeof event === "object" && event !== null ? event : {}) as Partial<EventEnvelope>;
  const fail = (why: string): never => {
    throw new InvalidEventError(`event rejected: ${why}`, e.trace_id, e.run_id, e.unit_id ?? undefined, e.type);
  };
  const envelope = validator.check("events/envelope.schema.yaml", event);
  if (!envelope.ok) fail(`envelope ${describeContractErrors(envelope.errors)}`);
  const contract = payloadContract(e.type!);
  if (!validator.has(contract)) fail(`type ${e.type} has no payload schema (${contract})`);
  const payload = validator.check(contract, e.payload);
  if (!payload.ok) fail(`${e.type} payload ${describeContractErrors(payload.errors)}`);
}

/** `sha256:` over the RFC 8785 canonical JSON of every field but content_hash — payload and actor included (FR-AUDIT-01). */
export function computeContentHash(event: Omit<EventEnvelope, "content_hash">): string {
  return canonicalDigest(event);
}

/** The chain's tail anchor, rewritten after every append so deleting or appending at the tail is detectable (design.md §14.5). */
export interface ChainHead {
  readonly schema_version: 1;
  readonly count: number;
  readonly content_hash: string | null;
}

export function headPath(path: string): string {
  return `${path}.head`;
}

/**
 * Reads every complete event in `path`, oldest first. A truncated final
 * line (a kill mid-append) is silently dropped — that event never
 * happened. Any other unparseable line is real corruption and throws.
 */
export function readEventLog(path: string): EventEnvelope[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").filter((l) => l !== "");
  const events: EventEnvelope[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      events.push(JSON.parse(lines[i]!) as EventEnvelope);
    } catch {
      if (i === lines.length - 1) break; // truncated tail — never happened
      throw new CorruptEventLogError(path, i + 1);
    }
  }
  return events;
}

/**
 * Appends one event, chaining it to the previous event's content_hash.
 * Returns the full envelope (with prev_hash/content_hash filled in) as
 * actually persisted. Throws InvalidEventError, writing nothing, when the
 * event fails its contracts.
 */
export function appendEvent(path: string, event: NewEvent): EventEnvelope {
  mkdirSync(dirname(path), { recursive: true });
  // Read-then-append must not interleave with another process's append, or the chain forks.
  return withFileLock(eventLogLockPath(path), () => appendEventWhileLocked(path, event));
}

/** The lock every writer of `path` holds while it reads the chain's tail and appends. */
export function eventLogLockPath(path: string): string {
  return `${path}.lock`;
}

/**
 * appendEvent for a caller that already holds eventLogLockPath(path), so
 * it can validate against the log and append under one lock hold (the lock
 * is not reentrant). Never call it without holding the lock.
 */
export function appendEventWhileLocked(path: string, event: NewEvent): EventEnvelope {
  mkdirSync(dirname(path), { recursive: true });
  const existing = readEventLog(path);
  const prevHash = existing.length > 0 ? (existing[existing.length - 1]!.content_hash ?? null) : null;
  // Redacted before hashing, so the chain covers exactly what is stored (FR-AUDIT-02).
  const withPrev: Omit<EventEnvelope, "content_hash"> = { ...redactDeep(event), prev_hash: prevHash };
  const contentHash = computeContentHash(withPrev);
  const full: EventEnvelope = { ...withPrev, content_hash: contentHash };
  validateEvent(full);
  appendFileSync(path, JSON.stringify(full) + "\n", "utf8");
  const head: ChainHead = { schema_version: 1, count: existing.length + 1, content_hash: contentHash };
  atomicWriteFileSync(headPath(path), JSON.stringify(head));
  return full;
}
