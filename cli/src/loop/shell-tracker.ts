// Tracker adapter over the `tera_tracker_*` shell contract (W8-INTAKE-002,
// FR-INTAKE-02, design.md §7.2): GitHub, Jira, Linear and a project's own
// `custom` tracker all reach the loop through one normalized read —
// `tera_tracker_list_assigned <assignee>` — so the orchestrator never
// branches on the provider (Symphony SPEC.md §11.2). Assigning a ticket to
// terafactory's tracker account *is* the "what to build" input (ADR-045).

import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { TrackerAssignedIssues } from "../types/generated/tracker-assigned.ts";
import type { TrackerComments } from "../types/generated/tracker-comments.ts";
import type { TrackerAdapter } from "./tracker.ts";
import type { Issue } from "./workflow.ts";

// One list call per poll; 60s matches the loader's default adapter budget.
const LIST_TIMEOUT_MS = 60_000;
const COMMENTS_CONTRACT = "tracker-comments.schema.yaml";

/** A tracker adapter call failed; guardrails.md `tracker_error`. */
export class TrackerReadError extends Error {
  readonly failureMode = "tracker_error";
  constructor(
    readonly impl: string,
    detail: string,
  ) {
    super(`tracker ${impl}: ${detail}`);
    this.name = "TrackerReadError";
  }
}

export interface ShellTrackerOptions {
  /** agentic.config.yaml `project.tracker`: github | jira | linear | custom. */
  readonly impl: string;
  /** agentic.config.yaml `factory.assignee`. */
  readonly assignee: string;
  /** Jira project or Linear team key: an account shared by several projects takes in only this one's tickets. */
  readonly projectKey?: string;
  /** GitHub issues have no workflow states: each open assigned issue is reported in this one, the workflow's first active state. */
  readonly activeState?: string;
  readonly repoRoot: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

type NormalizedIssue = TrackerAssignedIssues["issues"][number];

/** Maps one normalized tracker issue onto the loop's Issue (SPEC.md §4.1.1). */
export function toLoopIssue(it: NormalizedIssue): Issue {
  return {
    id: it.key,
    native_ref: null,
    identifier: it.key,
    // A ticket with no title is still work: its key names it (ADR-097).
    title: it.title.trim() === "" ? it.key : it.title,
    description: it.description,
    priority: it.priority,
    state: it.state,
    branch_name: null,
    url: it.url,
    assignee_id: null,
    labels: it.labels.map((l) => l.toLowerCase()),
    blocked_by: it.blocked_by.map((key) => ({ id: key, identifier: key, state: it.blocker_states?.[key] ?? null, ...(it.blocker_done?.includes(key) ? { done: true } : {}) })),
    dispatchable: true,
    created_at: null,
    updated_at: it.updated_at,
    relationship: { requester: it.reporter ?? null, assignees: [...(it.assignees ?? [])] },
  };
}

export interface ListCommentsOptions {
  /** agentic.config.yaml `project.tracker`: none | github | jira | linear | custom. */
  readonly impl: string;
  readonly issueKey: string;
  readonly repoRoot: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * A ticket's comments through `tera_tracker_list_comments`, oldest first,
 * bodies as plain text. Throws TrackerReadError when the adapter
 * fails, answers ok:false, or answers something that does not validate
 * against contracts/tracker-comments.schema.yaml.
 */
export async function listComments(opts: ListCommentsOptions): Promise<TrackerComments> {
  let result;
  try {
    result = await callAdapter({
      category: "tracker", impl: opts.impl, fn: "tera_tracker_list_comments", args: [opts.issueKey],
      repoRoot: opts.repoRoot, timeoutMs: LIST_TIMEOUT_MS,
      ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
    });
  } catch (err) {
    if (err instanceof AdapterError) throw new TrackerReadError(opts.impl, err.message);
    throw err;
  }
  const parsed = result.parsed as { ok?: unknown; reason?: unknown } | undefined;
  if (parsed?.ok !== true) {
    throw new TrackerReadError(opts.impl, `tera_tracker_list_comments failed: ${typeof parsed?.reason === "string" ? parsed.reason : "unparseable output"} (exit ${String(result.exitCode)})`);
  }
  const check = contractValidator().check(COMMENTS_CONTRACT, parsed);
  if (!check.ok) throw new TrackerReadError(opts.impl, `tera_tracker_list_comments answered outside its contract: ${describeContractErrors(check.errors)}`);
  return parsed as unknown as TrackerComments;
}

function isAssignedList(value: unknown): value is TrackerAssignedIssues {
  const v = value as Partial<TrackerAssignedIssues> | undefined;
  return v?.ok === true && v.operation === "list_assigned" && Array.isArray(v.issues);
}

export class ShellTrackerAdapter implements TrackerAdapter {
  constructor(private readonly opts: ShellTrackerOptions) {}

  /** The open tickets assigned to terafactory, normalized. Throws TrackerReadError on any adapter failure. */
  async listAssigned(): Promise<Issue[]> {
    let result;
    try {
      result = await callAdapter({
        category: "tracker",
        impl: this.opts.impl,
        fn: "tera_tracker_list_assigned",
        args: this.opts.projectKey ? [this.opts.assignee, this.opts.projectKey] : [this.opts.assignee],
        repoRoot: this.opts.repoRoot,
        timeoutMs: LIST_TIMEOUT_MS,
        ...(this.opts.env !== undefined ? { env: this.opts.env } : {}),
        ...(this.opts.terafactoryRoot !== undefined ? { terafactoryRoot: this.opts.terafactoryRoot } : {}),
      });
    } catch (err) {
      if (err instanceof AdapterError) throw new TrackerReadError(this.opts.impl, err.message);
      throw err;
    }
    if (!isAssignedList(result.parsed)) {
      const reason = (result.parsed as { reason?: unknown } | undefined)?.reason;
      throw new TrackerReadError(this.opts.impl, `tera_tracker_list_assigned failed: ${typeof reason === "string" ? reason : "unparseable output"} (exit ${String(result.exitCode)})`);
    }
    // Whatever the adapter answered, a ticket of another project is never this line's work.
    const key = this.opts.projectKey;
    const state = this.opts.activeState;
    return result.parsed.issues.filter((i) => key === undefined || i.key.startsWith(`${key}-`)).map((i) => (state === undefined ? toLoopIssue(i) : { ...toLoopIssue(i), state }));
  }

  async fetchIssuesByStates(states: readonly string[]): Promise<Issue[]> {
    if (states.length === 0) return [];
    const wanted = new Set(states.map((s) => s.trim().toLowerCase()));
    const assigned = await this.listAssigned();
    // A ticket assigned to the factory in a status the workflow does not name ("In Development" beside "In Progress") is never taken: said, not dropped silently (ADR-097).
    const outside = assigned.filter((i) => !wanted.has(i.state.trim().toLowerCase()));
    if (outside.length > 0) process.stderr.write(`${JSON.stringify({ event: "tracker.assigned_outside_states", tracker: this.opts.impl, states: [...states], tickets: outside.map((i) => ({ key: i.identifier, state: i.state })) })}\n`);
    return assigned.filter((i) => wanted.has(i.state.trim().toLowerCase()));
  }

  // An id no longer assigned (unassigned, closed) is omitted — SPEC.md §11.1's normal outcome.
  async fetchIssuesByIds(ids: readonly string[]): Promise<Issue[]> {
    if (ids.length === 0) return [];
    const wanted = new Set(ids);
    return (await this.listAssigned()).filter((i) => wanted.has(i.id));
  }
}
