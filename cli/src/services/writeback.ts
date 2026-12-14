// Typed write-back to the source ticket (W8-INTAKE-003, FR-INTAKE-03,
// design.md §7.2). As a unit moves, its ticket shows the station,
// branch/PR, commit, certificate and terminal state — carrying the same
// unit, run, trace and event identifiers as the event log — in one status
// comment the tracker adapter upserts. The requester sees progress without
// asking anyone, and the comment never asks for approval (principle G.1,
// ADR-045): it is rendered only from fixed templates and checked.

import { callAdapter, AdapterError } from "../adapters/loader.ts";
import type { RunRegistry } from "../loop/run-registry.ts";
import type { Writer } from "../loop/state-machine.ts";
import type { TrackerStatusRecord } from "../types/generated/tracker-status.ts";
import { redactText } from "../harness/redaction.ts";
import type { UnitState } from "../types/generated/vocabulary.ts";

/** First line of every status comment — how an adapter finds the one comment to edit. */
export const STATUS_MARKER = "terafactory status";
// One comment read plus one write per write-back; 60s matches the loader's default adapter budget.
const WRITEBACK_TIMEOUT_MS = 60_000;

const STATIONS: Readonly<Record<Exclude<UnitState, "halted" | "superseded">, NonNullable<TrackerStatusRecord["station"]>>> = {
  queued: "Backlog",
  planned: "Planned",
  building: "Building",
  verifying: "Testing",
  certified: "Certified",
  releasing: "Releasing",
  released: "Released",
};

// Phrases that would turn a status into a request for a human decision.
const APPROVAL_REQUEST = /\b(approv\w*|sign[- ]?off|please (review|confirm|check)|lgtm|confirm to proceed|waiting (for|on) (you|your|a human|review))\b/i;

/** A status comment asked for approval; FR-INTAKE-03 forbids it. */
export class ApprovalRequestError extends Error {
  readonly failureMode = "input_invalid";
  constructor(text: string) {
    super(`write-back text asks for approval: ${JSON.stringify(text)}`);
    this.name = "ApprovalRequestError";
  }
}

/** A tracker write failed; guardrails.md `tracker_error`. */
// Enough of the tracker's own words to say why; never a page of its output.
const FAILURE_DETAIL_MAX = 300;
// A tracker's words for a token that may not write there.
const FORBIDDEN = /not accessible by integration|\bHTTP 403\b|\b403 Forbidden\b|\bforbidden\b/i;

/**
 * Why a tracker refused a write-back, in words a person acts on (ADR-097):
 * its reason, what to grant when the token may not write there, and its own
 * words, redacted and short. The adapter's detail is never dropped.
 */
export function writeBackFailure(trackerImpl: string, reason: string | undefined, detail: string | undefined): string {
  const said = detail ? redactText(detail).replace(/\s+/g, " ").trim().slice(0, FAILURE_DETAIL_MAX) : "";
  const fix = FORBIDDEN.test(said)
    ? trackerImpl === "github" ? "the GitHub App needs Issues: Read & write on this repository" : `the ${trackerImpl} account may not comment on or move this ticket`
    : "";
  return `${reason ?? "unparseable output"}${fix ? `: ${fix}` : ""}${said ? ` (${said})` : ""}`;
}

export class TrackerWriteBackError extends Error {
  readonly failureMode = "tracker_error";
  constructor(detail: string) {
    super(detail);
    this.name = "TrackerWriteBackError";
  }
}

/** The floor station for a unit state; a halted unit shows the station it halted at; null once superseded. */
export function stationOf(state: UnitState, haltedFrom: UnitState | null): TrackerStatusRecord["station"] {
  if (state === "superseded") return null;
  if (state === "halted") return haltedFrom && haltedFrom !== "halted" && haltedFrom !== "superseded" ? STATIONS[haltedFrom] : "Backlog";
  return STATIONS[state];
}

export interface StatusInput {
  readonly registry: RunRegistry;
  readonly unitId: string;
  /** The guardrails.md HALT code, when the unit halted. */
  readonly haltCode?: string;
  readonly branch?: string;
  readonly prUrl?: string;
  readonly commit?: string;
  readonly certificateUrl?: string;
}

/** Builds the record from the run's own log, so tracker and log carry identical identifiers. */
export function buildStatusRecord(input: StatusInput): TrackerStatusRecord {
  const { registry, unitId } = input;
  const unit = registry.unit(unitId);
  const state: UnitState = unit?.state ?? "queued";
  const run = registry.run;
  return {
    schema_version: 1,
    unit_id: unitId,
    run_id: run.run_id,
    trace_id: registry.runTraceId,
    event_id: registry.lastEventId,
    state,
    station: stationOf(state, unit?.halted_from ?? null),
    halt: state === "halted" && input.haltCode !== undefined ? { code: input.haltCode } : null,
    revision: { branch: input.branch ?? null, pr_url: input.prUrl ?? null, commit: input.commit ?? null },
    certificate_url: input.certificateUrl ?? null,
    terminal_state: run.terminal_state ?? null,
  };
}

/** Throws ApprovalRequestError when `text` (code spans excluded — they are identifiers) asks for approval. */
export function assertNoApprovalRequest(text: string): void {
  const prose = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
  if (APPROVAL_REQUEST.test(prose)) throw new ApprovalRequestError(prose.trim());
}

/** The one status comment: marker line, factual lines, the end-of-run report when there is one, then the machine-readable record. */
export function renderStatusComment(record: TrackerStatusRecord, identifier: string, report?: string): string {
  const lines = [`${STATUS_MARKER} · ${identifier}`, ""];
  const station = record.station ?? "superseded by a newer revision";
  lines.push(record.halt ? `Station: ${station} — HALT \`${record.halt.code}\`` : `Station: ${station}`);
  if (record.revision.branch) lines.push(`Branch: \`${record.revision.branch}\``);
  if (record.revision.pr_url) lines.push(`Pull request: ${record.revision.pr_url}`);
  if (record.revision.commit) lines.push(`Commit: \`${record.revision.commit}\``);
  if (record.certificate_url) lines.push(`Certificate: ${record.certificate_url}`);
  if (record.terminal_state) lines.push(`Terminal state: ${record.terminal_state}`);
  // The status lines are the comment's own words and never ask; the report quotes the ticket and the agent, and says what waits on whom (ADR-095).
  assertNoApprovalRequest(lines.join("\n"));
  if (report) lines.push("", report, "");
  lines.push(`Run \`${record.run_id}\` · unit \`${record.unit_id}\` · event \`${record.event_id}\``, "", "```json", JSON.stringify(record, null, 2), "```");
  return lines.join("\n");
}

export interface WriteBackOptions {
  /** agentic.config.yaml `project.tracker`. */
  readonly trackerImpl: string;
  readonly issueKey: string;
  readonly identifier: string;
  readonly record: TrackerStatusRecord;
  /** The end-of-run report as Markdown, for a terminal status. */
  readonly report?: string;
  readonly registry: RunRegistry;
  readonly writer: Writer;
  readonly repoRoot: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Upserts the ticket's status comment through `tera_tracker_upsert_status`
 * and records `intake.writeback` with the event the status reflects.
 * Throws TrackerWriteBackError when the tracker refuses the write.
 */
export async function writeBack(opts: WriteBackOptions): Promise<void> {
  // The tracker is outside the trust boundary: nothing leaves unredacted (FR-AUDIT-02).
  const body = redactText(renderStatusComment(opts.record, opts.identifier, opts.report));
  let result;
  try {
    result = await callAdapter({
      category: "tracker",
      impl: opts.trackerImpl,
      fn: "tera_tracker_upsert_status",
      args: [opts.issueKey, body],
      repoRoot: opts.repoRoot,
      timeoutMs: WRITEBACK_TIMEOUT_MS,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
    });
  } catch (err) {
    if (err instanceof AdapterError) throw new TrackerWriteBackError(err.message);
    throw err;
  }
  const parsed = result.parsed as { ok?: boolean; reason?: string; detail?: string } | undefined;
  if (parsed?.ok !== true || result.exitCode !== 0) throw new TrackerWriteBackError(`tera_tracker_upsert_status failed: ${writeBackFailure(opts.trackerImpl, parsed?.reason, parsed?.detail)} (exit ${String(result.exitCode)})`);
  opts.registry.recordRunEvent("intake.writeback", { issue_key: opts.issueKey, station: opts.record.station, reflects_event_id: opts.record.event_id }, opts.writer);
}
