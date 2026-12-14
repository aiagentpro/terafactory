// Idempotent intake keyed on source (W8-INTAKE-001, FR-INTAKE-01,
// design.md §7.2). Every way work enters — a tracker assignment, a brief,
// a spec, a policy-declared event — is named by a `source_key`
// (`<kind>:<external id>`), and a source has at most one run: a webhook
// retry or a re-poll returns the existing run and records
// `intake.duplicate_ignored`, never a second run.
//
// Uniqueness is a filesystem claim, not a read-then-write check: the claim
// file is written to a temp path and hard-linked into place, which fails
// if the key is already claimed — atomic across processes, and the claim
// is complete the moment it exists. The run id is reserved in the claim
// before the run is created, so a crash in between resumes under the same
// id rather than creating a second run. The run itself is built in a temp
// directory and renamed into place: when two deliveries both find a claim
// with no run yet, exactly one rename wins.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventsPath, RunRegistry } from "../loop/run-registry.ts";
import { readEventLog } from "../loop/event-log.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import type { Writer } from "../loop/state-machine.ts";
import { redactText } from "../harness/redaction.ts";
import { withFileLock } from "../runtime/file-lock.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";

export const SOURCE_KINDS = ["tracker", "spec", "brief", "event"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
const SOURCE_KEY = /^(tracker|spec|brief|event):\S.*$/;

export const INTAKE_WRITER: Writer = { kind: "system", component: "intake" };

export class InvalidSourceKeyError extends Error {
  readonly failureMode = "invalid_source_key";
  constructor(readonly sourceKey: string) {
    super(`source_key ${JSON.stringify(sourceKey)} must be '<${SOURCE_KINDS.join("|")}>:<external id>'`);
    this.name = "InvalidSourceKeyError";
  }
}

export class IntakeClaimError extends Error {
  readonly failureMode = "intake_claim_corrupt";
  constructor(path: string, detail: string) {
    super(`intake claim ${path} is unreadable: ${detail}`);
    this.name = "IntakeClaimError";
  }
}

export interface IntakeRequest {
  readonly consumerRoot: string;
  readonly sourceKey: string;
  /** The delivery (webhook delivery id, poll tick) — recorded, never used for identity. */
  readonly deliveryId?: string;
  readonly policyDigest?: string;
  /** The ticket, brief or spec title; redacted before it is recorded. */
  readonly title?: string;
  /**
   * Who asked for the work and who else is assigned it, as the source names
   * them (W7-AUTH-005). Given on a redelivery, a change is recorded as
   * intake.relationship_changed; omitted, the recorded relationship stands.
   */
  readonly relationship?: Relationship;
  /** Keys of the tickets blocking this one, when the source reports them; a change is recorded like a reassignment. */
  readonly blockedBy?: readonly string[];
  /** The ticket's link in its tracker; recorded at intake, and on a later delivery when the run has none or it moved. */
  readonly url?: string | null;
  /**
   * The tracker poll reading again a ticket it already took (every pass, while
   * the ticket stays assigned): not a delivery, so no duplicate is recorded;
   * only a change of its relationship is.
   */
  readonly repoll?: boolean;
  /** A person sending the ticket again: a run that ended split into children is replaced by a new one, as a given-back run is (ADR-095). */
  readonly restart?: boolean;
}

export interface Relationship {
  readonly requester: string | null;
  readonly assignees: readonly string[];
}

/** What intake has on record for a run: its people and, when a delivery reported them, its blockers. */
export interface RecordedRelationship extends Relationship {
  readonly blocked_by?: readonly string[];
  readonly url?: string;
}

/** A tracker's link, kept only when it is a web address that holds no secret: the floor renders it as a link, and a redacted one would be neither. */
function ticketUrl(url: string | null | undefined): string | undefined {
  return typeof url === "string" && /^https?:\/\//.test(url) && redactText(url) === url ? url : undefined;
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort();
const same = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => (a ?? []).join("\n") === (b ?? []).join("\n");

export interface IntakeResult {
  readonly runId: string;
  readonly runDir: string;
  /** False for a redelivery: the source already had this run. */
  readonly created: boolean;
  readonly registry: RunRegistry;
}

interface Claim {
  readonly source_key: string;
  readonly run_id: string;
}

/** `tracker:<tracker kind>:<issue key>` — e.g. `tracker:jira:`. */
export function trackerSourceKey(trackerKind: string, issueKey: string): string {
  return `tracker:${trackerKind}:${issueKey}`;
}

/** `spec:sha256:<digest>` / `brief:sha256:<digest>` — content-addressed, so the same text is the same source. */
export function contentSourceKey(kind: "spec" | "brief", content: string): string {
  return `${kind}:sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/** `event:<kind>:<id>` — e.g. `event:webhook:<delivery-id>`. */
export function eventSourceKey(eventKind: string, id: string): string {
  return `event:${eventKind}:${id}`;
}

function claimPath(consumerRoot: string, sourceKey: string): string {
  // Hash the key: it may hold characters (`/`, `:`) that are unsafe in a file name.
  return join(runtimeDir(consumerRoot), "intake", `${createHash("sha256").update(sourceKey).digest("hex")}.json`);
}

function readClaim(path: string): Claim {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new IntakeClaimError(path, err instanceof Error ? err.message : String(err));
  }
  const claim = parsed as Partial<Claim>;
  if (typeof claim.source_key !== "string" || typeof claim.run_id !== "string") throw new IntakeClaimError(path, "missing source_key or run_id");
  return claim as Claim;
}

/** Claims `sourceKey` for `runId`; returns the existing claim instead when another delivery already holds it. */
function claim(consumerRoot: string, sourceKey: string, runId: string): Claim {
  const path = claimPath(consumerRoot, sourceKey);
  mkdirSync(join(runtimeDir(consumerRoot), "intake"), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify({ source_key: sourceKey, run_id: runId } satisfies Claim));
  try {
    linkSync(tmp, path);
    return { source_key: sourceKey, run_id: runId };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const existing = readClaim(path);
    if (existing.source_key !== sourceKey) throw new IntakeClaimError(path, `claim is for ${existing.source_key}`);
    return existing;
  } finally {
    unlinkSync(tmp);
  }
}

/** Whether the run ended with its ticket given back (unit.given_back, then run.terminal). */
function givenBack(runDir: string): boolean {
  if (!existsSync(eventsPath(runDir))) return false;
  const events = readEventLog(eventsPath(runDir));
  return events.some((e) => e.type === "unit.given_back") && events.some((e) => e.type === "run.terminal");
}

/** Whether the run ended because its ticket was split into children (unit.decomposed, then run.terminal). */
function endedSplit(runDir: string): boolean {
  if (!existsSync(eventsPath(runDir))) return false;
  const events = readEventLog(eventsPath(runDir));
  return events.some((e) => e.type === "unit.decomposed") && events.some((e) => e.type === "run.terminal");
}

/** Replaces a given-back run's claim with a new run's, once: under the claim's lock, so two deliveries start one run. */
function reclaim(consumerRoot: string, sourceKey: string, endedRunId: string): Claim {
  const path = claimPath(consumerRoot, sourceKey);
  return withFileLock(`${path}.lock`, () => {
    const current = readClaim(path);
    if (current.run_id !== endedRunId) return current;
    const next: Claim = { source_key: sourceKey, run_id: newTraceId() };
    atomicWriteFileSync(path, JSON.stringify(next));
    return next;
  });
}

function hasRunCreated(runDir: string): boolean {
  return existsSync(eventsPath(runDir)) && readEventLog(eventsPath(runDir)).some((e) => e.type === "run.created");
}

/** Builds the run (run.created + intake.received) in a temp dir and renames it into place; false if another delivery's rename won. */
function createRunOnce(runDir: string, req: IntakeRequest, runId: string, delivery: { delivery_id?: string }): boolean {
  const tmpDir = `${runDir}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  mkdirSync(tmpDir, { recursive: true });
  try {
    const registry = RunRegistry.create(tmpDir, req.sourceKey, INTAKE_WRITER, req.policyDigest, { runId });
    const title = req.title?.trim() ? redactText(req.title.trim()) : undefined;
    const rel = req.relationship ? { requester: req.relationship.requester, assignees: sorted(req.relationship.assignees) } : {};
    const blocked = req.blockedBy ? { blocked_by: sorted(req.blockedBy) } : {};
    const url = ticketUrl(req.url);
    registry.recordRunEvent("intake.received", { source_key: req.sourceKey, ...delivery, ...(title ? { title } : {}), ...(url ? { url } : {}), ...rel, ...blocked }, INTAKE_WRITER);
    try {
      renameSync(tmpDir, runDir);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return false;
      throw err;
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Intakes one source. The first delivery of a `source_key` creates its run
 * (`run.created`, `intake.received`); every later delivery — including
 * concurrent ones from other processes — returns that same run with
 * `created: false` and records `intake.duplicate_ignored`. A claimed key
 * whose run was never created (a crash between claim and create) is
 * created now under the claimed run id. Throws InvalidSourceKeyError for a
 * malformed key and IntakeClaimError for an unreadable claim.
 */
export function intake(req: IntakeRequest): IntakeResult {
  if (!SOURCE_KEY.test(req.sourceKey)) throw new InvalidSourceKeyError(req.sourceKey);
  const claimed = claim(req.consumerRoot, req.sourceKey, newTraceId());
  // A ticket given back and sent again is new work: a new run, the old one kept as it ended.
  const claimedDir = join(runtimeDir(req.consumerRoot), "runs", claimed.run_id);
  const held = givenBack(claimedDir) || (req.restart === true && endedSplit(claimedDir)) ? reclaim(req.consumerRoot, req.sourceKey, claimed.run_id) : claimed;
  const runDir = join(runtimeDir(req.consumerRoot), "runs", held.run_id);
  const delivery = req.deliveryId !== undefined ? { delivery_id: req.deliveryId } : {};

  if (!hasRunCreated(runDir)) {
    mkdirSync(join(runtimeDir(req.consumerRoot), "runs"), { recursive: true });
    if (createRunOnce(runDir, req, held.run_id, delivery)) {
      return { runId: held.run_id, runDir, created: true, registry: RunRegistry.resume(runDir) };
    }
  }
  const registry = RunRegistry.resume(runDir);
  if (!req.repoll) registry.recordRunEvent("intake.duplicate_ignored", { source_key: req.sourceKey, ...delivery }, INTAKE_WRITER);
  const url = ticketUrl(req.url);
  if (req.relationship || req.blockedBy || url) {
    const before = recordedRelationship(runDir);
    const people = req.relationship ?? before ?? { requester: null, assignees: [] };
    const blocked = req.blockedBy ? sorted(req.blockedBy) : before?.blocked_by;
    // The record holds people as the event log redacted them (an account that is also a .env value reads [REDACTED]): compare like with like.
    const recorded = (who: string | null): string | null => (who === null ? null : redactText(who));
    const peopleChanged = req.relationship !== undefined && (!before || before.requester !== recorded(people.requester) || !same(before.assignees, sorted(people.assignees.map((a) => recorded(a)!))));
    const blockersChanged = req.blockedBy !== undefined && !same(before?.blocked_by, blocked);
    // A run taken in before links were recorded gets its link from the next poll that reports one.
    const linkChanged = url !== undefined && before?.url !== url;
    if (peopleChanged || blockersChanged || linkChanged) {
      registry.recordRunEvent("intake.relationship_changed", { requester: people.requester, assignees: sorted(people.assignees), ...(blocked ? { blocked_by: [...blocked] } : {}), ...(url ?? before?.url ? { url: url ?? before!.url! } : {}) }, INTAKE_WRITER);
    }
  }
  return { runId: held.run_id, runDir, created: false, registry };
}

/** The run's latest recorded requester and assignees, or undefined when intake recorded none. */
export function recordedRelationship(runDir: string): RecordedRelationship | undefined {
  let rel: RecordedRelationship | undefined;
  for (const e of readEventLog(eventsPath(runDir))) {
    const p = e.payload as { requester?: string | null; assignees?: string[]; blocked_by?: string[]; url?: string };
    if ((e.type === "intake.received" && ("requester" in p || "blocked_by" in p || "url" in p)) || e.type === "intake.relationship_changed") {
      const blocked = p.blocked_by ?? rel?.blocked_by;
      const url = p.url ?? rel?.url;
      rel = { requester: p.requester ?? rel?.requester ?? null, assignees: p.assignees ?? rel?.assignees ?? [], ...(blocked ? { blocked_by: blocked } : {}), ...(url ? { url } : {}) };
    }
  }
  return rel;
}
