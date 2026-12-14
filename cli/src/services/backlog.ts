// The tracker's backlog on the floor and taking a ticket into the
// factory from it (ADR-063). The backlog is the open tickets in the
// WORKFLOW.md `tracker.backlog_states` that the factory has not taken yet.
// Taking one does exactly what a person would do in the tracker — move the
// kanban.md card under the first active state, or assign the ticket to
// terafactory's account and move it to that state — and records the intake
// at once, so the card becomes a unit on the floor immediately.

import { extensions } from "../extension/registry.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { settingsManaged } from "../config/managed-settings.ts";
import { KanbanMdTracker } from "../loop/kanban-tracker.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import { redactText } from "../harness/redaction.ts";
import type { Identity } from "../floor/auth.ts";
import { intake, trackerSourceKey } from "./intake.ts";
import { criterionLines, type WorkCriterion } from "./control.ts";
import { criteriaFromDescription } from "../loop/traceability.ts";
import { setAsideWords, type SetAsideLine } from "./criteria-draft.ts";
import type { PayloadIntakeCriteriaApproved } from "../types/generated/events/intake-criteria-approved.ts";
import { recordPhase } from "../loop/phase-timing.ts";

// The drafting agent's time, recorded on the ticket's unit once it has one.
const CRITERIA_WRITER = { kind: "system", component: "criteria_drafting" } as const;

// Trackers whose adapter marks the factory's tickets with a label, not an account: GitHub assigns issues only to people (ADR-100).
export const LABEL_INTAKE_TRACKERS: ReadonlySet<string> = new Set(["github"]);
/** The label those adapters add (factory/adapters/tracker/github.sh `_GH_FACTORY_LABEL`), named on the floor. */
export const FACTORY_LABEL = "terafactory";

/** Whether `kind` needs `factory.assignee`, the account whose assigned tickets are intake. */
export function needsFactoryAccount(kind: string): boolean {
  return kind !== "kanban" && kind !== "none" && !LABEL_INTAKE_TRACKERS.has(kind);
}

/** `factory.assignee` where the tracker takes tickets by account; a login left on a label tracker is not the factory's. */
export function factoryAccount(config: { readonly project: { readonly tracker: string }; readonly factory: { readonly assignee?: string } }): string | undefined {
  return needsFactoryAccount(config.project.tracker) && config.factory.assignee ? config.factory.assignee : undefined;
}

/**
 * ADR-100's move to the label, for a project still naming the account it
 * took tickets by: each open issue assigned to `account` that the factory
 * took (`taken`) gets the label, so its unit is still listed. Issues it
 * never took are not, so assigning to that account no longer sends work.
 * Returns the keys labelled, or the adapter's failure.
 */
export async function labelTakenIssues(consumerRoot: string, o: { readonly kind: string; readonly account: string; readonly taken: ReadonlySet<string>; readonly env?: NodeJS.ProcessEnv; readonly terafactoryRoot?: string }): Promise<{ readonly labelled: readonly string[]; readonly error?: string }> {
  const call = (fn: string, args: string[]) => callAdapter({
    category: "tracker", impl: o.kind, fn, args, repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
    ...(o.env ? { env: o.env } : {}), ...(o.terafactoryRoot ? { terafactoryRoot: o.terafactoryRoot } : {}),
  });
  const labelled: string[] = [];
  try {
    const listed = (await call("tera_tracker_list_available", ["", "", ""])).parsed as { ok?: boolean; reason?: string; issues?: { readonly key: string; readonly assignees?: readonly string[] }[] } | undefined;
    if (listed?.ok !== true || !Array.isArray(listed.issues)) return { labelled, error: `list_available: ${listed?.reason ?? "no response"}` };
    for (const issue of listed.issues.filter((i) => o.taken.has(i.key) && (i.assignees ?? []).includes(o.account))) {
      const added = (await call("tera_tracker_assign", [issue.key, ""])).parsed as { ok?: boolean; reason?: string } | undefined;
      if (added?.ok !== true) return { labelled, error: `assign ${issue.key}: ${added?.reason ?? "no response"}` };
      labelled.push(issue.key);
    }
    return { labelled };
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return { labelled, error: redactText(err.message) };
  }
}

export interface BacklogTracker {
  /** `kanban` for the account-free tracker, else the adapter impl (jira, linear, github). */
  readonly kind: string;
  readonly kanbanPath: string;
  readonly backlogStates: readonly string[];
  readonly activeState: string;
  readonly projectKey?: string;
  /** `factory.assignee`; absent for a tracker that marks the factory's tickets by label (ADR-100). */
  readonly assignee?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly terafactoryRoot?: string;
  /** WORKFLOW.md's terminal states: a blocker in one of them no longer holds a ticket. */
  readonly terminalStates?: readonly string[];
}

export interface AvailableTicket {
  readonly key: string;
  readonly title: string;
  readonly description: string | null;
  readonly state: string;
  readonly labels: readonly string[];
  readonly priority: number | null;
  readonly url: string | null;
  /** Already in an active state: the next pass takes it without anyone moving it (kanban.md only). */
  readonly ready?: boolean;
  /** The kind of work, its container and its sprint, where the tracker says. */
  readonly type?: { readonly kind: "story" | "bug" | "task" | "subtask" | "epic"; readonly name: string };
  readonly epic?: { readonly key: string; readonly title: string; readonly url?: string | null };
  readonly sprint?: { readonly id: string; readonly name: string; readonly state: "active" | "future" | "closed" };
  readonly updated_at?: string | null;
  /** Tickets that block it and are not done in the tracker. */
  readonly blocked_by?: readonly string[];
  /** Acceptance criteria its description states as AC lines, read before it is cut for the card. */
  readonly stated_criteria?: number;
  /** The staged work it is part of, as a registered extension reads it from what the factory wrote when raising it; the open edition has none. */
  readonly work?: StagedWork;
}

/** A kind of staged work and the fields that kind carries, which only its extension and the client module registered for it read. */
export interface StagedWork {
  readonly kind: string;
  readonly [field: string]: unknown;
}

// A card's epic on kanban.md, which has none of its own: a product plan writes it under the card (ADR-109).
const EPIC_LINE = /^\s*Epic:\s*(.+?)\s*$/m;
const PARENT_LINE = /^\s*Parent:\s*(\S+)\s*$/m;

/** The epic a card's Epic: line names, keyed by its plan and title so two plans' epics of one name stay apart. */
export function epicLineOf(description: string | null): AvailableTicket["epic"] | undefined {
  const title = EPIC_LINE.exec(description ?? "")?.[1];
  if (!title) return undefined;
  const parent = PARENT_LINE.exec(description ?? "")?.[1];
  return { key: `${parent ?? "epic"}:${title.toLowerCase()}`, title };
}

/** The staged work a registered extension reads from a ticket's text and labels; none in the open edition. */
export function workOf(description: string | null, labels: readonly string[]): AvailableTicket["work"] {
  return extensions.setup()?.workOf?.(description, labels);
}

type TrackerIssue = Omit<AvailableTicket, "blocked_by" | "stated_criteria"> & { readonly blocked_by?: readonly string[]; readonly blocker_states?: Readonly<Record<string, string>>; readonly blocker_done?: readonly string[] };

/** The floor's ticket from the tracker's normalized issue: what a backlog row shows, and what it needs to say whether it is ready. */
export function availableTicket(i: TrackerIssue, terminalStates: readonly string[] = []): AvailableTicket {
  // A blocker the tracker reports in a terminal state no longer holds the ticket, as the loop reads it.
  const done = new Set(terminalStates.map((s) => s.toLowerCase()));
  const open = (i.blocked_by ?? []).filter((k) => !done.has((i.blocker_states?.[k] ?? "").toLowerCase()) && !(i.blocker_done ?? []).includes(k));
  const stated = criteriaFromDescription(i.description)?.length ?? 0;
  const work = workOf(i.description, i.labels);
  return {
    key: i.key, title: i.title, description: i.description, state: i.state, labels: i.labels, priority: i.priority, url: i.url,
    ...(i.type ? { type: i.type } : {}), ...(i.epic ?? epicLineOf(i.description) ? { epic: i.epic ?? epicLineOf(i.description)! } : {}), ...(i.sprint ? { sprint: i.sprint } : {}),
    ...(i.updated_at !== undefined ? { updated_at: i.updated_at } : {}),
    ...(open.length > 0 ? { blocked_by: open } : {}), ...(stated > 0 ? { stated_criteria: stated } : {}),
    ...(work ? { work } : {}),
  };
}

export type Backlog =
  | { readonly kind: "ok"; readonly tickets: readonly AvailableTicket[]; /** The tracker held more waiting tickets than were read; what is shown is the first of them. */ readonly truncated?: true }
  | { readonly kind: "not_set_up"; readonly detail: string }
  | { readonly kind: "error"; readonly failure_mode: string; readonly detail: string };

export class BacklogError extends Error {
  constructor(message: string, readonly failure_mode: "control.not_in_backlog" | "control.intake_failed" | "control.not_set_up") {
    super(message);
    this.name = "BacklogError";
  }
}

// The approval event carries at most this many set-aside lines, each within these lengths (intake-criteria-approved.schema.yaml).
const MAX_SET_ASIDE = 20;
const SET_ASIDE_TEXT_MAX = 2000;
const SET_ASIDE_WHY_MAX = 500;
// One adapter call per floor request; a slow tracker must not hang the page.
const TRACKER_TIMEOUT_MS = 20_000;

/** The tickets the floor holds: a unit in any state but one given back holds its ticket. */
export function takenKeys(events: readonly EventEnvelope[], state: FactoryState = projectFactoryState(events, { now: new Date() })): ReadonlySet<string> {
  // A ticket given back, or split into children and put back in a backlog state, is new work again; a unit in any other state holds its ticket.
  const released = new Set(events.filter((e) => e.type === "unit.given_back" || e.type === "unit.decomposed").map((e) => e.unit_id));
  return new Set(Object.entries(state.units).filter(([id, u]) => !(u.state === "superseded" && released.has(id))).map(([id]) => id));
}

/** What a project on the platform with no tracker and no planned tickets is told: how work comes in. */
export const NO_TRACKER_YET = "No tickets yet. Describe what to build or use Ask to plan stories here, add one with Add work, or connect Jira, Linear or GitHub Issues under Connections.";

/** `backlog` without the tickets the floor already holds. */
export function withoutTaken(backlog: Backlog, taken: ReadonlySet<string>): Backlog {
  return backlog.kind === "ok" ? { ...backlog, tickets: backlog.tickets.filter((t) => !taken.has(t.key)) } : backlog;
}

/** The tickets the floor may offer for intake, newest state from the tracker, minus those already on the floor; `taken` is given by a caller that already holds the fold. */
export async function listBacklog(consumerRoot: string, tracker: BacklogTracker, taken?: ReadonlySet<string>): Promise<Backlog> {
  const waiting = await fetchBacklog(consumerRoot, tracker);
  return withoutTaken(waiting, taken ?? takenKeys(loadFactoryEvents(consumerRoot)));
}

/** What the tracker lists as waiting, as it answers: no event is read, so the answer can be kept and filtered per request. */
export async function fetchBacklog(consumerRoot: string, tracker: BacklogTracker): Promise<Backlog> {
  // GitHub issues have no workflow states: every open issue waits, so there is nothing to choose (ADR-097).
  if (tracker.backlogStates.length === 0 && tracker.kind !== "github") {
    return { kind: "not_set_up", detail: "Choose the backlog states under Connections (the statuses whose tickets wait to be built) to show them here." };
  }
  if (tracker.kind === "kanban") {
    const board = new KanbanMdTracker(join(consumerRoot, tracker.kanbanPath));
    const ticket = (ready: boolean) => (i: Awaited<ReturnType<KanbanMdTracker["fetchIssuesByStates"]>>[number]): AvailableTicket =>
      ({ ...availableTicket({ key: i.identifier, title: i.title, description: i.description, state: i.state, labels: i.labels, priority: i.priority, url: i.url }), ...(ready ? { ready: true } : {}) });
    const waiting = (await board.fetchIssuesByStates(tracker.backlogStates)).map(ticket(false));
    // Cards already under the active state show too, so nothing on kanban.md is invisible before its first pass.
    const ready = (await board.fetchIssuesByStates([tracker.activeState])).map(ticket(true));
    // On the platform no person edits kanban.md: its tickets are the ones the factory planned there (ADR-109), and with none the board says how work comes in.
    if (ready.length + waiting.length === 0 && settingsManaged(consumerRoot)) return { kind: "not_set_up", detail: NO_TRACKER_YET };
    return { kind: "ok", tickets: [...ready, ...waiting] };
  }
  if (!tracker.assignee && needsFactoryAccount(tracker.kind)) return { kind: "not_set_up", detail: `Choose the ${tracker.kind} account terafactory works as under Connections; the line takes the tickets assigned to it.` };
  // A ticket waiting in a backlog state is not held, whoever the tracker assigned it to: a default assignee puts new tickets on the factory's own account, which hid them from the Backlog and from the loop (ADR-095).
  // Held tickets are told apart only where a backlog state is also an active one.
  const activeAmongBacklog = tracker.backlogStates.some((s) => s.trim().toLowerCase() === tracker.activeState.trim().toLowerCase());
  try {
    const result = await callAdapter({
      category: "tracker", impl: tracker.kind, fn: "tera_tracker_list_available",
      args: [tracker.projectKey ?? "", tracker.backlogStates.join(","), activeAmongBacklog ? tracker.assignee ?? "" : ""],
      repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
      ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
    });
    const body = result.parsed as { ok?: boolean; reason?: string; detail?: string; issues?: TrackerIssue[]; truncated?: boolean } | undefined;
    if (body?.ok !== true || !Array.isArray(body.issues)) return { kind: "error", failure_mode: `tracker.${body?.reason ?? "no_response"}`, detail: redactText(body?.detail ?? "the tracker did not answer") };
    return { kind: "ok", tickets: body.issues.map((i) => availableTicket(i, tracker.terminalStates)), ...(body.truncated === true ? { truncated: true as const } : {}) };
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return { kind: "error", failure_mode: "tracker.unavailable", detail: redactText(err.message) };
  }
}

/**
 * Takes `key` from the backlog into the factory and records its intake;
 * returns the unit key. Throws BacklogError when the ticket is not in the
 * backlog or the tracker refuses — nothing is recorded then.
 */
/** Acceptance criteria approved for the ticket as it is taken in: drafted by `draftedBy`, or written by hand (null). */
export interface CriteriaApproval {
  readonly criteria: readonly WorkCriterion[];
  readonly draftedBy: string | null;
  /** automatic: taken as drafted, carrying every criterion the ticket states; person: edited or written by who took it. */
  readonly approval: "person" | "automatic";
  /** Lines read as the ticket's own criteria that the drafter set aside as not criteria, with why. */
  readonly setAside?: readonly SetAsideLine[];
  /** How long the agent took to draft them, on a monotonic clock; absent when a person wrote them. */
  readonly draftedMs?: number;
}

export async function takeIntoFactory(consumerRoot: string, who: Identity, key: string, tracker: BacklogTracker, policyDigest?: string, approval?: CriteriaApproval, created?: { readonly title: string; readonly url: string | null }): Promise<string> {
  // A ticket just created from the floor is taken as created; any other must be waiting in the backlog.
  const ticket = created ?? await waitingTicket(consumerRoot, key, tracker);
  // Checked before anything moves: a criterion the loop could not read back is refused with the ticket where it was.
  const lines = approval ? criterionLines(key, approval.criteria) : [];

  if (tracker.kind === "kanban") {
    moveKanbanCard(join(consumerRoot, tracker.kanbanPath), key, tracker.activeState);
    if (lines.length > 0) appendToKanbanCard(join(consumerRoot, tracker.kanbanPath), key, lines);
  } else await assignAndActivate(consumerRoot, key, tracker);

  const recorded = await recordIntake(consumerRoot, { id: who.id, writer: { kind: "operator", component: who.id } }, key, ticket, tracker, policyDigest, approval && lines.length > 0 ? { approval, lines, words: approvedWords(approval, who) } : undefined);
  const moved = tracker.kind === "kanban" ? `moved to ${tracker.activeState} in ${tracker.kanbanPath}` : `assigned in ${tracker.kind}`;
  recordOperatorAction(consumerRoot, who, { runId: recorded.runId, action: "intake", target: key, outcome: approval ? `${moved}; ${lines.length} acceptance criteria approved${approval.approval === "automatic" ? " as drafted" : ""}${recorded.shown}${setAsideWords(approval.setAside ?? [])}` : moved });
  return key;
}

// Who approves criteria drafted for a ticket that waits for a worker: the policy that took the ticket in, not a person.
const QUEUED_APPROVER = { id: "terafactory", writer: CRITERIA_WRITER } as const;

/**
 * Records criteria drafted for `key` while it waits for a worker:
 * the ticket is already in an active state, so nothing moves; its intake is
 * recorded as the loop's own would be, with the criteria approved as
 * drafted, and in a networked tracker they are shown on the ticket. Throws
 * ControlError, with nothing recorded, for a criterion the loop could not
 * read back.
 */
export async function recordQueuedCriteria(consumerRoot: string, key: string, ticket: { readonly title: string; readonly url: string | null }, tracker: BacklogTracker, draft: { readonly criteria: readonly WorkCriterion[]; readonly draftedBy: string; readonly setAside: readonly SetAsideLine[]; readonly draftedMs: number }, policyDigest?: string): Promise<string> {
  const lines = criterionLines(key, draft.criteria);
  const approval: CriteriaApproval = { criteria: draft.criteria, draftedBy: draft.draftedBy, approval: "automatic", setAside: draft.setAside, draftedMs: draft.draftedMs };
  const words = `Acceptance criteria drafted by ${draft.draftedBy}, carrying every criterion this ticket states, and approved as drafted while it waited for a worker`;
  return (await recordIntake(consumerRoot, QUEUED_APPROVER, key, ticket, tracker, policyDigest, { approval, lines, words })).runId;
}

/**
 * The ticket's intake under the source key the loop derives for it, so the
 * loop's own intake finds this run instead of creating another, with the
 * approved criteria recorded on it, timed on its unit and, in a networked
 * tracker, shown on the ticket. Returns the run and what the ticket was told.
 */
async function recordIntake(consumerRoot: string, by: { readonly id: string; readonly writer: { readonly kind: "operator" | "system"; readonly component: string } }, key: string, ticket: { readonly title: string; readonly url: string | null }, tracker: BacklogTracker, policyDigest: string | undefined, approved: { readonly approval: CriteriaApproval; readonly lines: readonly string[]; readonly words: string } | undefined): Promise<{ readonly runId: string; readonly shown: string }> {
  const run = intake({
    consumerRoot, sourceKey: trackerSourceKey(tracker.kind, key), deliveryId: `floor:${newTraceId()}`, title: ticket.title, url: ticket.url,
    // A person who took it in is its requester; a ticket the tracker made active keeps the people the loop's intake reads from it.
    ...(by.writer.kind === "operator" ? { relationship: { requester: by.id, assignees: [] }, restart: true } : {}), ...(policyDigest ? { policyDigest } : {}),
  });
  if (!approved) return { runId: run.runId, shown: "" };
  const { approval, lines } = approved;
  run.registry.recordRunEvent("intake.criteria_approved", { ticket: key, approved_by: by.id, approval: approval.approval, drafted_by: approval.draftedBy, criteria: lines.map((line) => ({ ac_id: line.trim().split(":")[0]!, line: line.trim() })) as PayloadIntakeCriteriaApproved["criteria"], ...(approval.setAside && approval.setAside.length > 0 ? { set_aside: approval.setAside.slice(0, MAX_SET_ASIDE).map((s) => ({ line: s.line, text: s.text.slice(0, SET_ASIDE_TEXT_MAX), why: s.why.slice(0, SET_ASIDE_WHY_MAX) })) as NonNullable<PayloadIntakeCriteriaApproved["set_aside"]> } : {}) }, by.writer);
  // Drafted before the ticket was taken in, so timed on its unit once it is.
  if (approval.draftedMs !== undefined) recordPhase(run.registry, key, "criteria", approval.draftedMs, CRITERIA_WRITER);
  // In a networked tracker the ticket shows what it will be certified against; the run's event is the record either way.
  const shown = tracker.kind !== "kanban" ? await commentCriteria(consumerRoot, key, tracker, lines, approved.words, approval.setAside ?? []) : "";
  return { runId: run.runId, shown };
}

/** `key` as it waits in the tracker's backlog, read by its key past the listed page; throws BacklogError when it does not wait. */
export async function waitingTicket(consumerRoot: string, key: string, tracker: BacklogTracker, held?: ReadonlySet<string>): Promise<AvailableTicket> {
  const taken = held ?? takenKeys(loadFactoryEvents(consumerRoot));
  const backlog = await listBacklog(consumerRoot, tracker, taken);
  if (backlog.kind === "not_set_up") throw new BacklogError(backlog.detail, "control.not_set_up");
  if (backlog.kind === "error") throw new BacklogError(backlog.detail, "control.intake_failed");
  // A ticket past the page the tracker listed is looked up by its key (ADR-097).
  const ticket = backlog.tickets.find((t) => t.key === key && t.ready !== true) ?? (tracker.kind !== "kanban" && !taken.has(key) ? await waitingByKey(consumerRoot, key, tracker) : null);
  if (!ticket) throw new BacklogError(`${key} is not waiting in the backlog (it may already be on the floor)`, "control.not_in_backlog");
  return ticket;
}

/** `key` read from the tracker by itself, when it waits in a backlog state (GitHub: open); null otherwise or when it cannot be read. */
async function waitingByKey(consumerRoot: string, key: string, tracker: BacklogTracker): Promise<AvailableTicket | null> {
  const result = await callAdapter({
    category: "tracker", impl: tracker.kind, fn: "tera_tracker_get_issue", args: [key], repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
    ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
  }).catch((err: unknown) => {
    if (err instanceof AdapterError) return null;
    throw err;
  });
  const body = result?.parsed as { ok?: boolean; issue?: unknown } | undefined;
  if (body?.ok !== true) return null;
  const read = providerIssue(body.issue);
  if (!read) return null;
  const waiting = tracker.kind === "github" ? read.state.toLowerCase() === "open" : tracker.backlogStates.some((s) => s.trim().toLowerCase() === read.state.trim().toLowerCase());
  return waiting ? availableTicket({ key, title: read.title, description: read.description, state: read.state, labels: [], priority: null, url: read.url }, tracker.terminalStates) : null;
}

/** The title, state, text and link of one issue as each tracker's own API answers it (get_issue passes the provider's shape through). */
function providerIssue(raw: unknown): { readonly title: string; readonly state: string; readonly description: string | null; readonly url: string | null } | null {
  const o = (raw ?? {}) as Record<string, unknown>;
  const linear = ((o["data"] as Record<string, unknown> | undefined)?.["issue"] ?? null) as Record<string, unknown> | null;
  const jira = (o["fields"] ?? null) as Record<string, unknown> | null;
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  if (linear) {
    const state = str((linear["state"] as Record<string, unknown> | undefined)?.["name"]);
    return state ? { title: str(linear["title"]) ?? "", state, description: str(linear["description"]), url: str(linear["url"]) } : null;
  }
  if (jira) {
    const state = str((jira["status"] as Record<string, unknown> | undefined)?.["name"]);
    return state ? { title: str(jira["summary"]) ?? "", state, description: str(jira["description"]), url: null } : null;
  }
  const state = str(o["state"]);
  return state ? { title: str(o["title"]) ?? "", state, description: str(o["body"]), url: str(o["url"]) } : null;
}

/** New work typed on the floor for a networked tracker (ADR-067 D3). */
export interface TrackerWork {
  readonly title: string;
  readonly description?: string;
  readonly criteria: readonly WorkCriterion[];
  readonly type: "story" | "bug";
}

/**
 * Creates the issue in the tracker (Jira, Linear, GitHub) with its details,
 * then takes it into the
 * factory as a dropped backlog ticket is taken: assigned to the factory and
 * moved to the active state, so the tracker stays where the work lives
 * (ADR-045, as amended by ADR-067). An issue created but refused the take
 * creates no unit; the error names it, and it waits in the Backlog.
 */
export async function createAndTake(consumerRoot: string, who: Identity, work: TrackerWork, tracker: BacklogTracker, policyDigest?: string): Promise<string> {
  if (!tracker.projectKey) throw new BacklogError(`no ${tracker.kind} project is set: choose one in Connections`, "control.not_set_up");
  const title = work.title.replace(/\s+/g, " ").trim();
  if (title === "") throw new BacklogError("new work needs a title", "control.intake_failed");
  // Checked before anything is created (the key is not known yet): a criterion the loop could not read back is refused with nothing written.
  if (work.criteria.length > 0) criterionLines("NEW-1", work.criteria);
  const description = work.description?.trim() ?? "";
  let created;
  try {
    created = await callAdapter({
      category: "tracker", impl: tracker.kind, fn: "tera_tracker_create_issue", args: [tracker.projectKey, work.type, title, description], repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
      ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
    });
  } catch (err) {
    if (err instanceof AdapterError) throw new BacklogError(`${tracker.kind} is unavailable: ${redactText(err.message)}`, "control.intake_failed");
    throw err;
  }
  const body = created.parsed as { ok?: boolean; issue_key?: string; reason?: string; detail?: string } | undefined;
  if (body?.ok !== true || !body.issue_key) throw new BacklogError(`${tracker.kind} refused to create the issue: ${redactText(body?.detail ?? body?.reason ?? "no response")}`, "control.intake_failed");
  const key = body.issue_key;
  try {
    // The criteria typed with it are approved by the person who added it, recorded on the run and shown on the ticket.
    return await takeIntoFactory(consumerRoot, who, key, tracker, policyDigest, work.criteria.length > 0 ? { criteria: work.criteria, draftedBy: null, approval: "person" } : undefined, { title, url: null });
  } catch (err) {
    if (err instanceof BacklogError) throw new BacklogError(`${key} was created in ${tracker.kind} but not taken into the factory: ${err.message}. It waits in the Backlog to be sent again.`, err.failure_mode);
    throw err;
  }
}

/** Who approved the criteria, in words for the ticket. */
function approvedWords(approval: CriteriaApproval, who: Identity): string {
  return approval.approval === "automatic"
    ? `Acceptance criteria drafted by ${approval.draftedBy ?? "the project's agent"}, carrying every criterion this ticket states, and approved as drafted when ${who.id} sent it to the terafactory floor`
    : `Acceptance criteria approved by ${who.id} on the terafactory floor`;
}

/** Posts the approved criteria on the ticket; returns how that went, for the operator action, since the take itself has already happened. */
async function commentCriteria(consumerRoot: string, key: string, tracker: BacklogTracker, lines: readonly string[], approved: string, setAside: readonly SetAsideLine[]): Promise<string> {
  const notCriteria = setAside.length > 0 ? ["Not taken as criteria:", ...setAside.map((s) => `- ${s.text} (${s.why})`)] : [];
  const body = [`${approved}; this ticket is built and certified against them:`, ...lines.map((l) => `- ${l.trim()}`), ...notCriteria].join("\n");
  try {
    const r = await callAdapter({
      category: "tracker", impl: tracker.kind, fn: "tera_tracker_add_comment", args: [key, body], repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
      ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
    });
    return (r.parsed as { ok?: boolean } | undefined)?.ok === true ? `, shown on the ticket` : `; not shown on the ticket: ${redactText(String((r.parsed as { reason?: string } | undefined)?.reason ?? "no answer"))}`;
  } catch (err) {
    if (err instanceof AdapterError) return `; not shown on the ticket: ${redactText(err.message)}`;
    throw err;
  }
}

/** Adds `lines` to the end of the card for `key`, after its description, in the section it is in now. */
export function appendToKanbanCard(path: string, key: string, lines: readonly string[]): void {
  const all = readFileSync(path, "utf8").split("\n");
  const at = all.findIndex((l) => l.startsWith(`- [${key}]`));
  let end = at + 1;
  while (end < all.length && /^ {2,}\S/.test(all[end]!)) end++;
  all.splice(end, 0, ...lines);
  atomicWriteFileSync(path, all.join("\n"));
}

async function assignAndActivate(consumerRoot: string, key: string, tracker: BacklogTracker): Promise<void> {
  const call = (fn: string, args: string[]) => callAdapter({
    category: "tracker", impl: tracker.kind, fn, args, repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
    ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
  });
  const refused = (what: string, body: unknown) => {
    const b = body as { reason?: string; detail?: string } | undefined;
    return new BacklogError(`${tracker.kind} refused to ${what} ${key}: ${redactText(b?.detail ?? b?.reason ?? "no response")}`, "control.intake_failed");
  };
  try {
    const assigned = await call("tera_tracker_assign", [key, tracker.assignee ?? ""]);
    if ((assigned.parsed as { ok?: boolean } | undefined)?.ok !== true) throw refused("assign", assigned.parsed);
    // The loop polls only the active states, so the ticket has to move into one.
    const moved = await call("tera_tracker_transition", [key, tracker.activeState]);
    if ((moved.parsed as { ok?: boolean } | undefined)?.ok !== true) {
      // Left assigned but unmoved, the ticket would be neither offered again nor polled.
      await call("tera_tracker_unassign", [key, tracker.assignee ?? ""]).catch(() => undefined);
      throw refused(`move to ${tracker.activeState}`, moved.parsed);
    }
  } catch (err) {
    if (err instanceof AdapterError) throw new BacklogError(`${tracker.kind} is unavailable: ${redactText(err.message)}`, "control.intake_failed");
    throw err;
  }
}

/** Moves the card for `key`, with its description lines, to the end of the `activeState` section; a card already there stays. */
export function moveKanbanCard(path: string, key: string, activeState: string): void {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const at = lines.findIndex((l) => l.startsWith(`- [${key}]`));
  if (at === -1) throw new BacklogError(`${key} is not in ${path}`, "control.not_in_backlog");
  const heading = lines.slice(0, at).reverse().find((l) => /^##\s/.test(l));
  if (heading?.trim().toLowerCase() === `## ${activeState.toLowerCase()}`) return;
  let end = at + 1;
  while (end < lines.length && /^ {2,}\S/.test(lines[end]!)) end++;
  const card = lines.splice(at, end - at);
  insertUnderHeading(lines, activeState, card);
  atomicWriteFileSync(path, lines.join("\n")); // the loop may be reading kanban.md right now
}

/** Removes the cards for `keys`, with their description lines, from a kanban.md; returns the keys it found. */
export function removeKanbanCards(path: string, keys: readonly string[]): string[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  const removed: string[] = [];
  for (const key of keys) {
    const at = lines.findIndex((l) => l.startsWith(`- [${key}]`));
    if (at === -1) continue;
    let end = at + 1;
    while (end < lines.length && /^ {2,}\S/.test(lines[end]!)) end++;
    lines.splice(at, end - at);
    removed.push(key);
  }
  if (removed.length > 0) atomicWriteFileSync(path, lines.join("\n")); // the loop may be reading kanban.md right now
  return removed;
}

/** Moves the card for `key`, with its description lines, from one kanban.md to the `state` section of another (ADR-107). */
export function transferKanbanCard(from: string, to: string, key: string, state: string): void {
  const lines = existsSync(from) ? readFileSync(from, "utf8").split("\n") : [];
  const at = lines.findIndex((l) => l.startsWith(`- [${key}]`));
  if (at === -1) throw new BacklogError(`${key} is not in ${from}`, "control.not_in_backlog");
  let end = at + 1;
  while (end < lines.length && /^ {2,}\S/.test(lines[end]!)) end++;
  const card = lines.slice(at, end);
  const there = existsSync(to) ? readFileSync(to, "utf8").split("\n") : ["# Backlog"];
  if (there.some((l) => l.startsWith(`- [${key}]`))) throw new BacklogError(`${key} is already in ${to}`, "control.intake_failed");
  insertUnderHeading(there, state, card);
  // Written to its new board first: a failure between the two writes leaves the card on both, never on neither.
  atomicWriteFileSync(to, there.join("\n"));
  lines.splice(at, end - at);
  atomicWriteFileSync(from, lines.join("\n"));
}

/** Appends `card` (a card line and its description lines) at the end of the `## <state>` section, creating it if absent. */
export function insertUnderHeading(lines: string[], state: string, card: readonly string[]): void {
  const heading = lines.findIndex((l) => l.trim().toLowerCase() === `## ${state.toLowerCase()}`);
  if (heading === -1) {
    lines.push("", `## ${state}`, ...card);
    return;
  }
  let end = heading + 1;
  while (end < lines.length && (lines[end]!.startsWith("- ") || /^ {2,}\S/.test(lines[end]!))) end++;
  lines.splice(end, 0, ...card);
}
