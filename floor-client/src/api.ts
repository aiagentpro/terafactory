// The client's only way to the server: the viewer's identity, the live
// floor view and the closed action set (design.md §8.5). The browser never
// writes lifecycle state itself (ADR-051): an action asks the server, which
// authorizes it, records it and changes state through the run registry.

import type { AvailableTicket as ServedTicket } from "../../cli/src/services/backlog.ts";
import { at } from "./base.ts";
import type { ApprovalItem, OrgSummary, OrgView, SsoView } from "./org-wire.ts";
import type { ComplianceView } from "../../cli/src/services/compliance.ts";
import type { HostHold } from "../../cli/src/floor/floor-api.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { GroupMapping, PeopleView, TeamMapping } from "../../cli/src/services/people.ts";
import type { SecretsView } from "../../cli/src/services/project-secrets.ts";
import type { CustomRole } from "../../cli/src/floor/roles.ts";
import type { MemberRow } from "../../cli/src/floor/auth.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import type { SettingsInput, SettingsView } from "../../cli/src/services/settings.ts";
import type { AgentReadiness } from "../../cli/src/harness/readiness.ts";
import type { AgentCatalog } from "../../cli/src/services/model-catalog.ts";
import type { ChecksDraft } from "../../cli/src/services/checks-draft.ts";
import type { NarrativeDraft } from "../../cli/src/services/narrative.ts";
import type { BootstrapView } from "../../cli/src/services/bootstrap-control.ts";
import type { GithubSignIn } from "../../cli/src/services/github-sign-in.ts";
import type { ExampleStatus, SetupDecision, SetupStatus } from "../../cli/src/services/setup.ts";
import type { UnitDetail } from "../../cli/src/types/generated/unit-detail.ts";
import type { CommitDetail, GitView } from "../../cli/src/floor/git-view.ts";
import type { CodeFile, CodeTree } from "../../cli/src/floor/code-view.ts";
import type { HistoryView, RecordDetail } from "../../cli/src/floor/history.ts";
import type { SearchResult } from "../../cli/src/floor/search.ts";
import type { TamperCheck } from "../../cli/src/floor/tamper.ts";
import type { PolicyPublication, PolicyStatus } from "../../cli/src/services/policy-publish.ts";
import type { Discovery } from "../../cli/src/services/connections.ts";
import type { PortfolioView } from "../../cli/src/floor/portfolio.ts";
import type { AuditorView, QaView } from "../../cli/src/floor/persona.ts";
import type { AgentsView } from "../../cli/src/floor/agents.ts";
import type { TeamView } from "../../cli/src/floor/team.ts";
import type { OrganizationDefaults, OrganizationMinimums, OrganizationSettings } from "../../cli/src/config/organization-rules.ts";

export interface Me {
  readonly id: string;
  readonly display_name?: string;
  readonly roles: readonly Persona[];
  readonly provider: "local" | "oidc" | "github";
  /** How recently, in minutes, the viewer must have signed in for an action that changes policy, people or the line (ADR-089). */
  readonly step_up_minutes?: number;
  readonly banner?: string;
  /** The banner's one next step for this person: manage people, or switch person. */
  readonly banner_action?: { readonly label: string; readonly href: string };
  /** What the page may offer this viewer; the server authorizes every call regardless. */
  readonly actions?: { readonly stop_unit: boolean; readonly stop_line: boolean; readonly recover: boolean; readonly add_work: boolean; readonly export?: boolean; readonly connect?: boolean; readonly configure?: boolean; readonly grant_exception?: boolean; readonly sign_as?: readonly string[]; readonly send_backlog?: boolean; readonly approve_criteria?: boolean; readonly raise_limit?: boolean; readonly manage_people?: boolean };
  /** Views beyond the persona views the sidebar may offer; each route authorizes again. */
  readonly views?: { readonly team: boolean; readonly floor?: boolean; readonly git?: boolean; readonly agents?: boolean; readonly history?: boolean } & { readonly [page: string]: boolean | undefined };
  /** Units held for a sign-off this person may give. */
  readonly awaiting_signature?: readonly string[];
  /** Units this person signed, still readable at the report's level. */
  readonly signed?: readonly string[];
  /** Where new work enters: a card on kanban.md from the floor, or an assignment in the tracker. */
  readonly work_entry?: "kanban" | "tracker";
  /** The check a new acceptance criterion names by default: the one that reports each test; null when there is none. */
  readonly proof_check?: string | null;
  /** The repository has no agentic.config.yaml yet: the floor serves only its setup. */
  readonly setup_required?: boolean;
  /** A Team Server with no project set up yet: the page opens on the server's first run. */
  readonly server_setup?: boolean;
  /** The hosted platform's organization home: the organization this page is for. */
  readonly platform_org?: { readonly slug: string; readonly name: string };
  /** The hosted platform's root, before an organization is chosen. */
  readonly platform_root?: boolean;
}

export type MeResult = { readonly kind: "ok"; readonly me: Me } | { readonly kind: "signed_out" } | { readonly kind: "error"; readonly detail: string };

export async function fetchMe(): Promise<MeResult> {
  const r = await fetch(at("/api/me"), { credentials: "same-origin" });
  if (r.status === 401) return { kind: "signed_out" };
  if (!r.ok) return { kind: "error", detail: `the floor answered ${r.status}` };
  return { kind: "ok", me: (await r.json()) as Me };
}

export type FloorFeed =
  | { readonly kind: "live"; readonly view: FactoryState; readonly receivedAt: number }
  | { readonly kind: "reconnecting"; readonly view: FactoryState | null; readonly receivedAt: number | null }
  | { readonly kind: "denied"; readonly detail: string };

/** EventSource.CLOSED: the browser gave the stream up and will not retry it. */
const SOURCE_CLOSED = 2;
/** The browser's own retry delay, doubled per failed reopen so a restarting server is not hammered. */
export const RECONNECT_MIN_MS = 3_000;
export const RECONNECT_MAX_MS = 30_000;

/** How the stream is opened and a reopen scheduled; tests pass fakes. */
export interface StreamDeps {
  readonly open?: (url: string) => EventSource;
  readonly later?: (fn: () => void, ms: number) => () => void;
}

/**
 * Subscribes to /api/floor/stream. EventSource reconnects on its own while
 * the server answers the stream; a reply it refuses (a 502 while the server
 * restarts) closes it for good, so the stream is opened again with backoff
 * until a view arrives. While reconnecting, the last view stays on screen
 * marked as such, never presented as live (§13.7 required states). Returns
 * the unsubscribe.
 */
export function subscribeFloor(onFeed: (feed: FloorFeed) => void, deps: StreamDeps = {}): () => void {
  const open = deps.open ?? ((url) => new EventSource(url));
  const later = deps.later ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
  let last: { view: FactoryState; at: number } | null = null;
  let source: EventSource | null = null;
  let cancelReopen: (() => void) | null = null;
  let failures = 0;
  let unsubscribed = false;
  const connect = (): void => {
    if (unsubscribed) return;
    const s = open(at("/api/floor/stream"));
    source = s;
    s.addEventListener("floor", (e) => {
      failures = 0;
      last = { view: JSON.parse((e as MessageEvent<string>).data) as FactoryState, at: Date.now() };
      onFeed({ kind: "live", view: last.view, receivedAt: last.at });
    });
    s.onerror = () => {
      if (s.readyState === SOURCE_CLOSED && last === null) {
        // A stream refused outright (403) never opens; say so rather than spin.
        onFeed({ kind: "denied", detail: "Your roles do not include any run on this floor." });
        return;
      }
      onFeed({ kind: "reconnecting", view: last?.view ?? null, receivedAt: last?.at ?? null });
      if (s.readyState !== SOURCE_CLOSED) return;
      s.close();
      cancelReopen = later(connect, Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** failures));
      failures += 1;
    };
  };
  connect();
  return () => {
    unsubscribed = true;
    cancelReopen?.();
    source?.close();
  };
}

export type UnitResult = { readonly kind: "ok"; readonly detail: UnitDetail } | { readonly kind: "missing" | "denied" | "error"; readonly detail: string };

/** One unit's detail, already gated per role by the server. */
export async function fetchUnit(unitId: string): Promise<UnitResult> {
  const r = await fetch(at(`/api/units/${encodeURIComponent(unitId)}`), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", detail: (await r.json()) as UnitDetail };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  const kind = r.status === 404 ? "missing" : r.status === 403 ? "denied" : "error";
  return { kind, detail: body.detail ?? `the floor answered ${r.status}` };
}

export type ActionRequest =
  | { readonly kind: "stop"; readonly unit_id: string; readonly reason?: string }
  | { readonly kind: "stop"; readonly scope: "line"; readonly reason?: string }
  | { readonly kind: "recover"; readonly unit_id: string; readonly action: string; readonly commit?: string }
  | { readonly kind: "recover"; readonly scope: "line" | "fixed_base" }
  | { readonly kind: "intake"; readonly title: string; readonly type?: "story" | "bug"; readonly description?: string; readonly criteria?: readonly { readonly given: string; readonly when: string; readonly then: string; readonly check: string; readonly test?: string }[] }
  | { readonly kind: "intake"; readonly key: string; readonly criteria?: readonly { readonly given: string; readonly when: string; readonly then: string; readonly check: string; readonly test?: string }[]; readonly drafted_by?: string | null }
  | { readonly kind: "line"; readonly action?: "restart" }
  | { readonly kind: "file-fix"; readonly unit_id: string }
  | { readonly kind: "file-fix"; readonly gate: string }
  | { readonly kind: "grant-exception"; readonly unit_id: string }
  /** A first change with no pull request, merged by a person on the floor (ADR-110). */
  | { readonly kind: "merge-first-change"; readonly unit_id: string }
  | { readonly kind: "sign-control"; readonly unit_id: string; readonly rule_id: string }
  | { readonly kind: "approve-criteria"; readonly unit_id: string }
  | { readonly kind: "raise-limit"; readonly unit_id: string; readonly to: number }
  | { readonly kind: "require-certify" }
  | { readonly kind: "give-back"; readonly unit_id: string; readonly reason: string }
  | { readonly kind: "clarify"; readonly unit_id: string; readonly text: string }
  | { readonly kind: "answer"; readonly unit_id: string; readonly text: string }
  /** An Engineering Lead lets a security finding stand, from the ticket that found it. */
  | { readonly kind: "security-exception"; readonly unit_id: string; readonly gate_id: string; readonly fingerprint: string; readonly reason: string };

/** A ticket waiting in the tracker's backlog states that the factory has not taken yet, as the floor serves it (type, epic, sprint: ). */
export interface AvailableTicket extends ServedTicket {
  /** Sent to the factory: its criteria are being drafted, or the draft fell short and a person finishes it. */
  readonly draft?: TicketDraft;
  /** A story of the plan waiting for review, by the plan's unit: sent by approving the plan. */
  readonly in_review?: string;
}

/** A backlog ticket's acceptance criteria being drafted in the background, or the draft a person finishes. */
export type TicketDraft =
  | { readonly kind: "drafting"; readonly since: string; readonly by: string }
  | { readonly kind: "failed"; readonly detail: string; readonly criteria: readonly { readonly given: string; readonly when: string; readonly then: string; readonly check: string; readonly test?: string }[]; readonly drafted_by: string | null };

export type BacklogResult =
  | { readonly kind: "ok"; readonly tickets: readonly AvailableTicket[]; readonly truncated?: true; readonly stale?: { readonly age_ms: number; readonly detail: string }; /** How long ago the tracker gave this answer. */ readonly age_ms?: number }
  | { readonly kind: "not_set_up" | "error" | "denied"; readonly detail: string };

// The last backlog this page read, per project, so a board opened again shows it at once while the next answer comes.
const keptBacklogs = new Map<string, BacklogResult>();
const BACKLOG_SESSION_KEY = "tera.backlog:";

/** The last good backlog this tab read for this project, or null: in memory, else from the tab's session (a reload). */
export function keptBacklog(): BacklogResult | null {
  const url = at("/api/tracker/backlog");
  const held = keptBacklogs.get(url);
  if (held) return held;
  try {
    const saved = sessionStorage.getItem(BACKLOG_SESSION_KEY + url);
    return saved ? (JSON.parse(saved) as BacklogResult) : null;
  } catch {
    // Storage blocked or unreadable: the page waits for the floor's answer instead.
    return null;
  }
}

/** Keeps a good backlog; any other answer but a failure (none yet, denied) drops what was kept, so a stale one is never shown again. */
function keep(url: string, b: BacklogResult): void {
  if (b.kind === "error") return;
  try {
    if (b.kind === "ok") {
      keptBacklogs.set(url, b);
      sessionStorage.setItem(BACKLOG_SESSION_KEY + url, JSON.stringify(b));
    } else {
      keptBacklogs.delete(url);
      sessionStorage.removeItem(BACKLOG_SESSION_KEY + url);
    }
  } catch {
    // Full or blocked: the in-memory copy, set or dropped above, still serves this tab.
  }
}

/** Drops what this tab kept of a deleted project's backlog, so a project made again under its name never shows it. */
export function forgetProjectBacklog(org: string, slug: string): void {
  const prefix = `/o/${org}/p/${slug}/`;
  for (const url of [...keptBacklogs.keys()]) if (url.startsWith(prefix)) keptBacklogs.delete(url);
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const k = sessionStorage.key(i);
      if (k?.startsWith(BACKLOG_SESSION_KEY + prefix)) sessionStorage.removeItem(k);
    }
  } catch {
    // Storage blocked: nothing was kept there to drop.
  }
}

/** The tickets the viewer may take into the factory; "denied" when the viewer may not enter work. */
export async function fetchBacklog(): Promise<BacklogResult> {
  const url = at("/api/tracker/backlog");
  try {
    const r = await fetch(url, { credentials: "same-origin" });
    const body = (await r.json().catch(() => ({}))) as BacklogResult & { detail?: string };
    if (r.status === 403) {
      const denied: BacklogResult = { kind: "denied", detail: body.detail ?? "not allowed" };
      keep(url, denied);
      return denied;
    }
    if (!r.ok) return { kind: "error", detail: body.detail ?? `the floor answered ${r.status}` };
    keep(url, body);
    return body;
  } catch {
    return { kind: "error", detail: "the floor could not be reached" };
  }
}

/** What new work did to the line: started it, found it running, found it stopped by a person, or could not start it. */
export type LineForWork = "started" | "running" | "paused" | "not_permitted" | "unavailable";
export type ActionResult = { readonly ok: true; readonly outcome: string; readonly units: readonly string[]; readonly line?: LineForWork } | { readonly ok: false; readonly detail: string; readonly failure_mode?: string };

/** Posts one action as JSON (the server refuses anything else) and returns what happened or why not. */
export async function postAction(req: ActionRequest): Promise<ActionResult> {
  const { kind, ...body } = req;
  try {
    const r = await fetch(at(`/api/actions/${kind}`), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const parsed = (await r.json().catch(() => ({}))) as { outcome?: string; units?: string[]; detail?: string; line?: LineForWork; failure_mode?: string };
    if (r.ok) return { ok: true, outcome: parsed.outcome ?? "done", units: parsed.units ?? [], ...(parsed.line ? { line: parsed.line } : {}) };
    return { ok: false, detail: parsed.detail ?? `the floor answered ${r.status}`, ...(parsed.failure_mode ? { failure_mode: parsed.failure_mode } : {}) };
  } catch {
    return { ok: false, detail: "the floor could not be reached" };
  }
}

export type { PolicyPublication, PolicyStatus };

/** Where a policy change went, in words for the save's message; empty when there is no remote to reach. */
export function publicationText(p: PolicyPublication | undefined): string {
  if (!p || p.kind === "local") return "";
  if (p.kind === "pushed") return ` Pushed to ${p.branch}: certification uses it now.`;
  if (p.kind === "pull_request") return ` Committed on ${p.branch}, in pull request #${p.number}: certification uses it once that is merged.`;
  return ` Not on the remote yet, so certification still uses the old rules: ${p.how}.`;
}

export interface Shell {
  readonly project: { readonly name: string; readonly default_branch: string; readonly trackers: readonly string[] } | null;
  readonly workflow_digest: string | null;
  readonly git: { readonly branch: string; readonly head: string | null; readonly sync: { readonly ahead: number; readonly behind: number; readonly upstream: string } | null; readonly worktrees: number } | null;
  /** The continuous loop for this project; absent from older servers. */
  /** Whether the rules certification reads differ from the ones set here. */
  readonly policy?: PolicyStatus;
  readonly line?: { readonly running: boolean; readonly state?: "running" | "waiting" | "backing_off" | "paused" | "needs_agent"; readonly next_pass_at?: string | null; readonly interval_ms?: number; readonly stops?: number; readonly last_pass?: { readonly finished_at?: string; readonly error?: string; readonly failure_mode?: string } | null; readonly jobs?: FleetJobs; /** With needs_agent: no agent's key is saved yet. */ readonly needs_key?: boolean };
  readonly portfolio?: boolean;
}

/** On the platform, a project's tickets its workers are working and those queued for one, in the order they are taken. */
export interface FleetJobs {
  readonly running: readonly string[];
  readonly queued: readonly string[];
  /** Set while no worker takes the next one for want of the host's memory or CPU. */
  readonly held?: HostHold;
  /** Tickets the organization may start now, under its plan's limit on tickets running at once. */
  readonly free?: number;
}

/** The project facts around the floor: name, trackers, WORKFLOW.md digest, git chip. Null when the viewer may not see the floor. */
export async function fetchShell(): Promise<Shell | null> {
  const r = await fetch(at("/api/shell"), { credentials: "same-origin" });
  return r.ok ? ((await r.json()) as Shell) : null;
}

export type PolicyResult =
  | { readonly kind: "ok"; readonly policy: { readonly status: "not_recorded" } | { readonly status: "available"; readonly run_id: string; readonly run_digest: string | null; readonly current_digest: string; readonly level: "full" | "summary"; readonly document: Readonly<Record<string, unknown>> } }
  | { readonly kind: "denied" | "error"; readonly detail: string };

/** The policy in force, at the level the viewer's roles allow; reading it is audited on the server. */
export async function fetchPolicy(): Promise<PolicyResult> {
  const r = await fetch(at("/api/policy"), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", policy: (await r.json()) as Extract<PolicyResult, { kind: "ok" }>["policy"] };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type { GitView, GitCommit, CommitDetail, Proof } from "../../cli/src/floor/git-view.ts";

/** The Git view as the server authorized it for this viewer. */
export async function fetchGit(): Promise<{ readonly kind: "ok"; readonly git: GitView } | { readonly kind: "denied" | "error"; readonly detail: string }> {
  const r = await fetch(at("/api/git"), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", git: (await r.json()) as GitView };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type CommitResult = { readonly kind: "ok"; readonly detail: CommitDetail } | { readonly kind: "missing" | "denied" | "error"; readonly detail: string };

export async function fetchCommit(sha: string): Promise<CommitResult> {
  const r = await fetch(at(`/api/git/commits/${encodeURIComponent(sha)}`), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", detail: (await r.json()) as CommitDetail };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 404 ? "missing" : r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type { CodeTree, CodeFile, CodeEntry } from "../../cli/src/floor/code-view.ts";

export type CodeResult<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "missing" | "denied" | "error"; readonly detail: string };

async function codeCall<T>(path: string): Promise<CodeResult<T>> {
  const r = await fetch(at(path), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", value: (await r.json()) as T };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 404 ? "missing" : r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

const codeQuery = (ref: string, path: string): string => `ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`;
/** One directory of the code at a branch or commit (ADR-114). */
export const fetchCodeTree = (ref: string, path: string) => codeCall<CodeTree>(`/api/git/tree?${codeQuery(ref, path)}`);
/** One file's text at a branch or commit, or why it is not shown. */
export const fetchCodeFile = (ref: string, path: string) => codeCall<CodeFile>(`/api/git/file?${codeQuery(ref, path)}`);
/** Where the browser downloads the code: a zip at `ref`, or the default branch's history as a git bundle. */
export const codeDownloadUrl = (ref: string, format: "zip" | "bundle"): string => at(`/api/git/archive?ref=${encodeURIComponent(ref)}&format=${format}`);

export type { HistoryView, HistoryRecord, RecordDetail } from "../../cli/src/floor/history.ts";

/** Signed history as the server authorized it for this viewer. */
/** A lesson the factory recorded (ADR-082): promoted into AGENTS.md or dismissed by whoever sets policy. */
export interface LessonView { readonly heading: string; readonly section: string; readonly date: string | null; readonly body: string }
export const fetchLessons = () => jsonCall<{ readonly lessons: readonly LessonView[] }>("/api/lessons", undefined, false);
export const actOnLesson = (heading: string, action: "promote" | "dismiss", words?: string) => jsonCall<{ readonly ok: boolean; readonly lessons_pushed?: boolean; readonly detail?: string }>("/api/actions/lesson", { method: "POST", body: JSON.stringify({ heading, action, ...(words ? { words } : {}) }) }, false);

export async function fetchHistory(): Promise<{ readonly kind: "ok"; readonly history: HistoryView } | { readonly kind: "error"; readonly detail: string }> {
  const r = await fetch(at("/api/history"), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", history: (await r.json()) as HistoryView };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type RecordResult = { readonly kind: "ok"; readonly detail: RecordDetail } | { readonly kind: "missing" | "denied" | "error"; readonly detail: string };

export async function fetchRecord(id: string): Promise<RecordResult> {
  const r = await fetch(at(`/api/records/${encodeURIComponent(id)}`), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", detail: (await r.json()) as RecordDetail };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 404 ? "missing" : r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type { TamperCheck };
export type TamperResult = { readonly kind: "ok"; readonly check: TamperCheck } | { readonly kind: "error"; readonly detail: string };

/** Runs the tamper trials on one record; read-only on the server. */
export async function fetchTamperCheck(id: string): Promise<TamperResult> {
  const r = await fetch(at(`/api/records/${encodeURIComponent(id)}/tamper-check`), { credentials: "same-origin" });
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return r.ok ? { kind: "ok", check: body as unknown as TamperCheck } : { kind: "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type { SearchResult, SearchHit } from "../../cli/src/floor/search.ts";

/** Searches what the viewer may read; aborted by `signal` when the query changes. */
export async function fetchSearch(q: string, signal?: AbortSignal): Promise<SearchResult | null> {
  const r = await fetch(at(`/api/search?q=${encodeURIComponent(q)}`), { credentials: "same-origin", ...(signal ? { signal } : {}) });
  return r.ok ? ((await r.json()) as SearchResult) : null;
}

/** Asks the server for an export; the file comes back to be saved by the browser, nothing else changes. */
export async function postExport(req: { readonly run_id: string; readonly unit_id?: string; readonly audience: Persona }): Promise<{ readonly ok: true; readonly fileName: string; readonly html: string; readonly withheld: boolean } | { readonly ok: false; readonly detail: string }> {
  try {
    const r = await fetch(at("/api/actions/export"), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(req) });
    const body = (await r.json().catch(() => ({}))) as { file_name?: string; html?: string; sidecar?: { redaction_applied: boolean }; detail?: string };
    if (r.ok && body.html && body.file_name) return { ok: true, fileName: body.file_name, html: body.html, withheld: body.sidecar?.redaction_applied ?? false };
    return { ok: false, detail: body.detail ?? `the floor answered ${r.status}` };
  } catch {
    return { ok: false, detail: "the floor could not be reached" };
  }
}

export type { PortfolioView, Aggregate } from "../../cli/src/floor/portfolio.ts";

/** Aggregates of the viewer's teams' projects; never an identifier, never another team. */
export async function fetchPortfolio(): Promise<{ readonly kind: "ok"; readonly portfolio: PortfolioView } | { readonly kind: "denied" | "error"; readonly detail: string }> {
  const r = await fetch(at("/api/portfolio"), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", portfolio: (await r.json()) as PortfolioView };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export type { QaView, AuditorView, SignOff } from "../../cli/src/floor/persona.ts";

async function getJson<T>(path: string): Promise<{ readonly kind: "ok"; readonly data: T } | { readonly kind: "denied" | "error"; readonly detail: string }> {
  const r = await fetch(at(path), { credentials: "same-origin" });
  if (r.ok) return { kind: "ok", data: (await r.json()) as T };
  const body = (await r.json().catch(() => ({}))) as { detail?: string };
  return { kind: r.status === 403 ? "denied" : "error", detail: body.detail ?? `the floor answered ${r.status}` };
}

export const fetchQaView = (): ReturnType<typeof getJson<QaView>> => getJson<QaView>("/api/views/qa");
export const fetchAuditorView = (): ReturnType<typeof getJson<AuditorView>> => getJson<AuditorView>("/api/views/auditor");
export type { AgentsView } from "../../cli/src/floor/agents.ts";
/** The Agents view: outcome telemetry, routing preferences and decisions. */
export const fetchAgentsView = (): ReturnType<typeof getJson<AgentsView>> => getJson<AgentsView>("/api/views/agents");
export type { TeamView } from "../../cli/src/floor/team.ts";
/** The team view: per requester and team, built, first pass, cost and halts, and recurring standards findings. */
export const fetchTeamView = (days?: 7 | 30): ReturnType<typeof getJson<TeamView>> => getJson<TeamView>(days ? `/api/views/team?days=${days}` : "/api/views/team");

/** One variable an adapter reads; a secret is only ever reported as set or not. */
export interface EnvField { readonly name: string; readonly hint: string; readonly secret: boolean; readonly optional: boolean; readonly set?: boolean; readonly value?: string; readonly url?: string; readonly permissions?: string }

export interface ConnectionView {
  readonly category: "tracker" | "git_host";
  readonly impl: string;
  readonly settings: Readonly<Record<string, string | readonly string[]>>;
  readonly env: readonly EnvField[];
  readonly ready: boolean;
}

export interface ConnectionsView {
  /** On the managed platform: secrets are kept encrypted per organization, not in a .env. */
  readonly managed?: boolean;
  readonly options: { readonly tracker: readonly string[]; readonly git_host: readonly string[] };
  readonly connections: readonly ConnectionView[];
  readonly env_for: { readonly tracker: Readonly<Record<string, readonly EnvField[]>>; readonly git_host: Readonly<Record<string, readonly EnvField[]>> };
  readonly signing: { readonly provider: string; readonly ready: boolean; readonly keyring: { readonly present: boolean; readonly valid: boolean; readonly current?: string; readonly fingerprint?: string }; readonly key: { readonly configured: boolean; readonly exists: boolean } };
  /** With GitHub in use: the sign-in terafactory works as, and whether GitHub accepts it (ADR-066 D6). */
  readonly github?: GithubSignIn;
  /** Each agent's own model-provider credential, by kind and names only. */
  readonly agents?: readonly AgentCredentialView[];
}

export interface AgentCredentialView {
  readonly agent: string;
  readonly kinds: readonly { readonly id: string; readonly label: string; readonly help?: { readonly url: string; readonly note: string }; readonly fields: readonly { readonly name: string; readonly label: string; readonly secret: boolean; readonly optional: boolean }[] }[];
  readonly saved?: {
    readonly kind: string;
    readonly label: string;
    readonly set: readonly string[];
    readonly settings: Readonly<Record<string, string>>;
    readonly saved_at: string;
    readonly saved_by: string;
    readonly test?: { readonly ok: boolean; readonly at: string; readonly detail: string };
    readonly monthly_limit_usd?: number;
  };
  readonly spent_this_month_usd: number;
  readonly at_limit: boolean;
}

export interface ConnectionInput {
  readonly category: "tracker" | "git_host";
  readonly impl: string;
  readonly settings?: Readonly<Record<string, string | readonly string[]>>;
  readonly env?: Readonly<Record<string, string>>;
}

export async function jsonCall<T>(path: string, init?: RequestInit, mounted = true): Promise<{ readonly ok: true; readonly body: T } | { readonly ok: false; readonly detail: string; readonly failure_mode?: string; readonly where?: readonly string[]; /** The next way to try, when this one cannot work (ADR-108). */ readonly next?: string }> {
  try {
    const r = await fetch(mounted ? at(path) : path, { credentials: "same-origin", ...(init ?? {}), ...(init?.body ? { headers: { "content-type": "application/json" } } : {}) });
    const body = (await r.json().catch(() => ({}))) as T & { detail?: string; failure_mode?: string; where?: readonly string[]; next?: string };
    // A refusal keeps its typed reason and, where it names them, the files it is about.
    return r.ok ? { ok: true, body } : { ok: false, detail: body.detail ?? `the floor answered ${r.status}`, ...(typeof body.failure_mode === "string" ? { failure_mode: body.failure_mode } : {}), ...(Array.isArray(body.where) ? { where: body.where } : {}), ...(typeof body.next === "string" ? { next: body.next } : {}) };
  } catch {
    return { ok: false, detail: "the floor could not be reached" };
  }
}

/** Adds a project to the organization, from GitHub or created there, through the organization's own action (ADR-107): its roles are checked there. */
export const addOrgProject = (org: string, body: { readonly repository: string } | { readonly create: "github"; readonly name: string }) =>
  jsonCall<{ readonly next: string; readonly repository?: string }>(`/o/${encodeURIComponent(org)}/api/org/projects`, { method: "POST", body: JSON.stringify(body) }, false);
/** Runs a project's setup on its own floor at `floor` (/o/<org>/p/<slug>/), as its setup screen does on the platform. */
export const setUpProjectAt = (floor: string, name: string) =>
  jsonCall<{ readonly next: string }>(`${floor.replace(/\/?$/, "/")}api/actions/setup`, { method: "POST", body: JSON.stringify({ name }) }, false);

/** The tracker, git host and signing as configured now. */
export const fetchConnections = () => jsonCall<ConnectionsView>("/api/connections");
/** A live, read-only check with the values typed so far; nothing is saved. */
export const testConnection = (input: ConnectionInput) => jsonCall<{ readonly ok: boolean; readonly detail: string }>("/api/actions/connect-test", { method: "POST", body: JSON.stringify(input) });
export type { Discovery };
/** Looks Jira up from the typed login: the account, the projects and the settings they imply. Writes nothing. */
export const discoverConnection = (input: ConnectionInput) => jsonCall<Discovery>("/api/actions/connect-discover", { method: "POST", body: JSON.stringify(input) });
/** Saves the connection: secrets to .env, settings to the committed config. */
export const saveConnection = (input: ConnectionInput) => jsonCall<{ readonly changed: readonly string[]; readonly committed: boolean; readonly note: string; readonly published?: PolicyPublication }>("/api/actions/connect", { method: "POST", body: JSON.stringify(input) });
/** Removes the GH_TOKEN saved in .env, so the person's own gh sign-in is used again (ADR-066 D6). */
/** Setup's tracker step passed on purpose, recorded on the project. */
export const skipTracker = () => jsonCall<{ readonly outcome: "tracker_skipped" }>("/api/actions/connect-skip-tracker", { method: "POST", body: "{}" });
export const forgetGithubToken = () => jsonCall<{ readonly outcome: "token_removed" | "no_saved_token" }>("/api/actions/connect-forget-github-token", { method: "POST", body: "{}" });
/** Tests an agent's credential with its provider and saves it only if accepted. */
export const saveAgentCredential = (input: { readonly agent: string; readonly kind: string; readonly values: Readonly<Record<string, string>>; readonly monthly_limit_usd?: number }) =>
  jsonCall<{ readonly detail: string; readonly provider_usage?: { readonly used_usd: number; readonly limit_usd: number | null } }>("/api/actions/agent-credential", { method: "POST", body: JSON.stringify(input) });
/** The agents the one setup card offers, with whose key is saved. */
export interface AgentSetupView {
  readonly chosen: string | null;
  readonly suggested: string | null;
  readonly keys: boolean;
  readonly can_save_key: boolean;
  readonly agents: readonly { readonly agent: string; readonly ready: boolean; readonly saved: string | null; readonly runs_on?: string; readonly kinds: AgentCredentialView["kinds"] }[];
}
export const fetchAgentSetup = () => jsonCall<AgentSetupView>("/api/agent-setup");
/** Saves the key when one is typed, then chooses the agent on its model, in one step. */
export const setUpAgent = (input: { readonly agent: string; readonly kind?: string; readonly values?: Readonly<Record<string, string>> }) =>
  jsonCall<{ readonly key?: string; readonly model: string; readonly changed: readonly string[] }>("/api/actions/agent-setup", { method: "POST", body: JSON.stringify(input) });
/** The organization's agent keys, one per agent, for every project: its Admins'. */
export const fetchOrgAgentKeys = (org: string) => jsonCall<{ readonly agents: readonly AgentCredentialView[] }>(`/o/${encodeURIComponent(org)}/api/org/agent-keys`, undefined, false);
export const saveOrgAgentKey = (org: string, input: { readonly agent: string; readonly kind: string; readonly values: Readonly<Record<string, string>> }) =>
  jsonCall<{ readonly detail: string }>(`/o/${encodeURIComponent(org)}/api/org/agent-keys`, { method: "POST", body: JSON.stringify(input) }, false);
export const forgetOrgAgentKey = (org: string, agent: string) =>
  jsonCall<{ readonly outcome: "credential_removed" | "no_saved_credential" }>(`/o/${encodeURIComponent(org)}/api/org/agent-keys/forget`, { method: "POST", body: JSON.stringify({ agent }) }, false);
/** Removes an agent's saved credential. */
export const forgetAgentCredential = (agent: string) => jsonCall<{ readonly outcome: "credential_removed" | "no_saved_credential" }>("/api/actions/agent-credential-forget", { method: "POST", body: JSON.stringify({ agent }) });
/** Turns certificate signing on (terafactory signing init --commit). */
export const turnOnSigning = () => jsonCall<{ readonly key_id: string; readonly committed: boolean; readonly published?: PolicyPublication }>("/api/actions/signing", { method: "POST", body: "{}" });

/** The factory's settings as configured now, with which agents and runners can work on this machine. */
export const fetchSettings = () => jsonCall<SettingsView>("/api/settings");
/** One agent checked again on this machine, after the person installed or signed it in. */
export const fetchAgentReadiness = (agent: string) => jsonCall<AgentReadiness>(`/api/settings/agent?name=${encodeURIComponent(agent)}`);
export const fetchModels = (refresh: boolean) => jsonCall<Readonly<Record<string, AgentCatalog>>>(`/api/settings/models${refresh ? "?refresh=1" : ""}`);
/** Saves the settings: refused when invalid or not workable here, else committed on the default branch naming who saved. */
/** The project's agent drafts the checks, read-only; nothing is written until they are saved. */
export const draftChecks = () => jsonCall<ChecksDraft>("/api/actions/draft-checks", { method: "POST", body: "{}" });
/** The project's bootstrap: what it proved, what it could not fix, and the run's state (BOOT.3, BOOT.4). */
export const fetchBootstrap = () => jsonCall<BootstrapView>("/api/bootstrap");
/**
 * Follows the bootstrap as it happens (BOOT.7): the whole view each time its
 * log, findings or recipe change. EventSource reconnects on its own; a stream
 * the server refuses closes for good, and one view is then fetched instead.
 * Returns the unsubscribe.
 */
export function subscribeBootstrap(onView: (v: BootstrapView) => void, onError: (detail: string) => void, open: (url: string) => EventSource = (url) => new EventSource(url)): () => void {
  const s = open(at("/api/bootstrap/stream"));
  s.addEventListener("bootstrap", (e) => onView(JSON.parse((e as MessageEvent<string>).data) as BootstrapView));
  s.onerror = () => {
    if (s.readyState !== SOURCE_CLOSED) return;
    void fetchBootstrap().then((r) => (r.ok ? onView(r.body) : onError(r.detail)));
  };
  return () => s.close();
}
/** Plans a new product from its description into the team's backlog, once. */
/** The idea given when the project was started, and its planning unit once queued. */
export const fetchProductIdea = () => jsonCall<{ readonly description: string | null; /** Whether describing a product is offered: none yet, its code still to be written. */ readonly offer: boolean; readonly planned_unit?: string; /** While no agent is chosen: what gives the project one. */ readonly agent_step?: string }>("/api/product/idea");
/** `confirmed`: plan these words as they are, after a plan read them as no product (ADR-109). */
export const describeProduct = (description: string, confirmed = false) => jsonCall<{ readonly detail: string; readonly unit: string; readonly outcome: "planning" | "planned_before" }>("/api/actions/describe-product", { method: "POST", body: JSON.stringify({ description, ...(confirmed ? { confirmed: true } : {}) }) });
/** New words for the kept idea while its plan is only queued: they take the queued plan's place. */
/** One waiting ticket with its whole description, for its details in the Backlog. */
export const fetchTicket = (key: string) => jsonCall<AvailableTicket>(`/api/tracker/ticket?key=${encodeURIComponent(key)}`);
/** Discards the plan waiting for review, its stories with it. */
export const discardPlan = () => jsonCall<{ readonly detail: string; readonly unit: string; readonly outcome: "discarded" }>("/api/actions/discard-plan", { method: "POST", body: "{}" });
export const redescribeIdea = (description: string) => jsonCall<{ readonly detail: string; readonly unit: string; readonly outcome: "queued" }>("/api/actions/product-idea", { method: "POST", body: JSON.stringify({ description }) });
/** An Ask conversation (ADR-111): the person's messages and the agent's answers, oldest first. */
export interface ConversationView {
  readonly id: string;
  readonly by: string;
  readonly started_at: string;
  readonly turns: readonly { readonly role: "person" | "agent"; readonly text: string; readonly at: string; readonly pending?: boolean; readonly failed?: string; readonly cost_usd?: number }[];
  readonly document?: { readonly kind: "upload" | "repository"; readonly name: string };
  readonly planned_unit?: string;
  /** The latest requirements the agent summarised, which Plan this plans. */
  readonly requirements?: string | null;
}
export const fetchConversations = () => jsonCall<{ readonly conversations: readonly { readonly id: string; readonly started_at: string; readonly first: string; readonly planned_unit?: string }[] }>("/api/conversations");
export const fetchConversation = (id: string) => jsonCall<ConversationView>(`/api/conversations/${encodeURIComponent(id)}`);
export const fetchDocuments = () => jsonCall<{ readonly documents: readonly string[] }>("/api/documents");
/** A requirements document to give the agent: uploaded text or file, or a document of the repository by its path. */
export type AskDocument = { readonly name: string; readonly text: string } | { readonly name: string; /** A Word or PDF file, base64: the floor reads its text. */ readonly data: string } | { readonly path: string };
/** A message to the agent; a document given with it is read with it, the first message too. */
export const askAgent = (conversation: string | null, text: string, document?: AskDocument) => jsonCall<{ readonly conversation: ConversationView }>("/api/actions/ask", { method: "POST", body: JSON.stringify({ ...(conversation ? { conversation } : {}), text, ...(document ? { document } : {}) }) });
export const attachToConversation = (conversation: string, doc: AskDocument) => jsonCall<{ readonly conversation: ConversationView }>("/api/actions/ask-attach", { method: "POST", body: JSON.stringify({ conversation, ...doc }) });
export const planFromConversation = (conversation: string) => jsonCall<{ readonly unit: string; readonly outcome: "planning" | "planned_before" }>("/api/actions/ask-plan", { method: "POST", body: JSON.stringify({ conversation }) });

/** Where the latest product plan stands (ADR-109). */
/** A plan's story: for review, what it does, its criteria and assumptions; once approved, whether it was sent. */
export interface PlanItem {
  readonly key: string;
  readonly title: string;
  readonly epic: string | null;
  readonly after?: readonly string[];
  readonly sent?: boolean;
  readonly about?: string;
  readonly criteria?: readonly { readonly ac_id: string; readonly given: string; readonly when: string; readonly then: string; readonly check: string }[];
  readonly assumptions?: readonly string[];
}

export type ProductPlanStatus =
  | { readonly kind: "none" }
  | { readonly kind: "triaged"; readonly unit: string; readonly reading: "research" | "unclear"; readonly reason: string; readonly description?: string; readonly suggested_description?: string; readonly questions?: readonly string[]; readonly assumptions?: readonly { readonly question: string; readonly answer: string }[] }
  | { readonly kind: "proposed"; readonly unit: string; readonly skeleton: string; readonly stories: number; readonly epics: readonly { readonly title: string; readonly stories: number }[]; readonly description?: string; readonly reading?: string; readonly items?: readonly PlanItem[];
    readonly stack?: { readonly name: string; readonly source: "declared" | "described" | "code" | "assumed" }; readonly revisions?: readonly { readonly key: string; readonly revises: string; readonly why: string }[] }
  | { readonly kind: "approved"; readonly unit: string; readonly skeleton: string; readonly items?: readonly PlanItem[] }
  | { readonly kind: "planning"; readonly unit: string; readonly description?: string; readonly since?: string;
    readonly progress?: { readonly step: "waiting" | "reading" | "writing" | "checking"; readonly corrections: number; readonly doing?: string; readonly usual_ms?: number } }
  | { readonly kind: "discarded"; readonly unit: string; readonly stories: number; readonly description?: string };
export const fetchProductPlan = () => jsonCall<ProductPlanStatus>("/api/product/plan");

/** Starts a bootstrap in the background; `write` also puts the proven recipe on the policy branch. */
export const runBootstrap = (write: boolean) => jsonCall<{ readonly ok: boolean }>("/api/actions/bootstrap-run", { method: "POST", body: JSON.stringify({ write }) });
export const raiseFinding = (id: string) => jsonCall<{ readonly ok: boolean; readonly ticket?: string }>("/api/actions/bootstrap-raise", { method: "POST", body: JSON.stringify({ id }) });
export const applyFindingFix = (id: string) => jsonCall<{ readonly ok: boolean; readonly committed?: boolean; readonly kept?: boolean; readonly pull_request?: { readonly number: number; readonly url: string } }>("/api/actions/bootstrap-apply", { method: "POST", body: JSON.stringify({ id }) });
export const dismissFinding = (id: string, reason: string) => jsonCall<{ readonly ok: boolean }>("/api/actions/bootstrap-dismiss", { method: "POST", body: JSON.stringify({ id, reason }) });
/** The project's agent drafts the codebase narrative, read-only; a person approves it before it is written. */
export const draftNarrative = () => jsonCall<NarrativeDraft>("/api/actions/draft-narrative", { method: "POST", body: "{}" });
export const approveNarrative = (narrative: string) => jsonCall<{ ok: boolean; committed?: boolean; detail?: string }>("/api/actions/approve-narrative", { method: "POST", body: JSON.stringify({ narrative }) });
/** Who signs in and with which roles. */
export const fetchPeople = () => jsonCall<PeopleView>("/api/settings/people");
/** Saves the people, and the GitHub teams, identity-provider groups and custom roles given; each absent is left as it is. */
export const savePeople = (members: readonly MemberRow[], mappings: { readonly teams?: readonly TeamMapping[]; readonly groups?: readonly GroupMapping[]; readonly custom_roles?: readonly CustomRole[] } = {}) => jsonCall<{ readonly outcome: "saved" | "unchanged"; readonly changed: readonly string[]; readonly committed: boolean; readonly published?: PolicyPublication }>("/api/actions/people", { method: "POST", body: JSON.stringify({ members, ...mappings }) });
/** A regulatory pack's setup (ADR-099): what the repository shows, the kept documents, the checklist. */
export type { ComplianceView } from "../../cli/src/services/compliance.ts";
export const fetchCompliance = (pack: string) => jsonCall<ComplianceView>(`/api/compliance/${encodeURIComponent(pack)}`);
/** One setup action: start, save (settings), draft, edit (document, text), confirm (document, version), turn-on, off, raise (need). */
export const complianceAction = (pack: string, action: string, extra: Readonly<Record<string, unknown>> = {}) =>
  jsonCall<{ readonly ok: boolean; readonly detail?: string; readonly ticket?: string; readonly version?: number; readonly drafted?: readonly string[]; readonly by?: string }>("/api/actions/compliance", { method: "POST", body: JSON.stringify({ ...extra, pack, action }) });
export const saveSettings = (input: SettingsInput) => jsonCall<{ readonly outcome: "saved" | "unchanged"; readonly changed: readonly string[]; readonly committed: boolean; readonly settings_version?: number; readonly published?: PolicyPublication }>("/api/actions/settings", { method: "POST", body: JSON.stringify(input) });

/** Where the repository stands for setup: a git repository, its branch, what setup writes, and whether it can start with the example project. */
export type SetupView = SetupStatus & { readonly example?: ExampleStatus; readonly decisions?: readonly SetupDecision[]; /** On the hosted platform: people sign in through it, so no sample sign-ins. */ readonly hosted?: boolean };
export const fetchSetup = () => jsonCall<SetupView>("/api/setup");
/** Writes and commits the example project with this agent, signing on when asked; the floor then serves the board. */
export const runExampleSetup = (agent: string, sign: boolean) => jsonCall<{ readonly created: readonly string[]; readonly committed: boolean; readonly signing_key: string | null; readonly next: string }>("/api/actions/setup-example", { method: "POST", body: JSON.stringify({ agent, sign }) });
/** Sets the repository up; the floor then serves the full board on the same address. */
export const runSetup = (name: string, samplePeople = false, direct = false) => jsonCall<{ readonly created: readonly string[]; readonly committed: boolean; readonly next: string }>("/api/actions/setup", { method: "POST", body: JSON.stringify({ name, ...(samplePeople ? { sample_people: true } : {}), ...(direct ? { direct: true } : {}) }) });
/** Makes `base` the branch setup works from and certification trusts; answers the setup as it then stands. */
export const chooseSetupBase = (base: string) => jsonCall<SetupView>("/api/actions/setup-base", { method: "POST", body: JSON.stringify({ base }) });

/** The projects on a Team Server the viewer may open; absent on a floor that serves one repository. */
export interface ProjectsView {
  readonly current: string | null;
  readonly projects: readonly { readonly name: string; readonly team?: string; readonly ready: boolean; readonly detail?: string }[];
  readonly can_add: boolean;
}

export const fetchProjects = () => jsonCall<ProjectsView>("/api/projects");
/** Adds a repository as a project; the server clones it and starts its line. */
export const addProject = (input: { readonly repo: string; readonly name?: string; readonly team?: string }) =>
  jsonCall<{ readonly project: { readonly name: string; readonly ready: boolean; readonly detail?: string } }>("/api/projects", { method: "POST", body: JSON.stringify(input) });

/** One step of a Team Server's first run, and the page that does it. */
export interface OnboardingStep {
  readonly id: string;
  readonly done: boolean;
  readonly label: string;
  readonly href: string;
}

/** What is left between the first sign-in and the first certified change; absent on a floor that serves one repository. */
export interface ServerSetupView {
  readonly steps: readonly OnboardingStep[];
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly sign_in: "local" | "oidc" | "github";
  readonly can_configure: boolean;
}

export const fetchServerSetup = () => jsonCall<ServerSetupView>("/api/server/setup");
/** What is left between a project and its first certified change, each step done by a recorded fact. */
export interface ProjectChecklistView {
  readonly steps: readonly { readonly id: string; readonly done: boolean; readonly label: string; readonly href: string; readonly who: string; readonly optional?: boolean; /** The viewer may take it. */ readonly yours?: boolean }[];
  readonly first_ticket_at: string | null;
  readonly first_certified_at: string | null;
}
export const fetchProjectChecklist = () => jsonCall<ProjectChecklistView>("/api/onboarding");
/** Sign-in for the whole server: GitHub, or Google Workspace, Microsoft Entra ID or Okta; everyone signs in again. */
export const saveServerSignIn = (input: { readonly provider: "github" | "google" | "entra" | "okta"; readonly keep_current?: boolean } & Readonly<Record<string, unknown>>) =>
  jsonCall<{ readonly next: string }>("/api/server/sign-in", { method: "POST", body: JSON.stringify(input) });
/** The GitHub App the server works as, tested by minting a token before it is kept. */
export const saveServerGithubApp = (input: { readonly app_id: string; readonly installation_id: string; readonly private_key: string }) =>
  jsonCall<{ readonly account: string | null }>("/api/server/github-app", { method: "POST", body: JSON.stringify(input) });

/** The person's organizations on the hosted platform, and those their email's domain may join; read at the root, whatever page asks. */
export interface PlatformMe {
  readonly account: { readonly id: string; readonly email: string; readonly name: string | null };
  readonly organizations: readonly { readonly slug: string; readonly name: string; readonly status: string }[];
  readonly joinable: readonly { readonly id: string; readonly slug: string; readonly name: string }[];
  /** terafactory staff: shown the way to the admin console. */
  readonly staff?: boolean;
}
export const fetchPlatformMe = () => jsonCall<PlatformMe>("/api/platform/me", undefined, false);
export const joinOrganization = (id: string) => jsonCall<{ readonly next: string }>(`/api/platform/join/${encodeURIComponent(id)}`, { method: "POST", body: "{}" }, false);

/** An organization's plan limits and this month's use: why its tickets wait, when they do. */
export interface OrgUsage {
  readonly plan: string;
  readonly limits: { readonly max_running: number; readonly sandbox_minutes: number | null; readonly budget_usd: number | null; readonly max_seats: number | null };
  readonly used: { readonly running: number; readonly queued: number; readonly sandbox_minutes: number; readonly spent_usd: number };
  readonly at_limit: "concurrency" | "sandbox_minutes" | "budget" | null;
}
/** A month's metered use: the organization's Admins'. */
export interface MonthUsage {
  readonly month: string; readonly tickets: number; readonly sandbox_minutes: number; readonly spent_usd: number;
  readonly seats: number; readonly seats_peak: number; readonly storage_bytes: number; readonly storage_bytes_peak: number;
}
export const fetchMonthUsage = (org: string, month?: string) => jsonCall<{ readonly usage: MonthUsage; readonly plan: OrgUsage }>(`/o/${encodeURIComponent(org)}/api/org/usage/month${month ? `?month=${encodeURIComponent(month)}` : ""}`, undefined, false);
/** One of the organization's GitHub connections (ADR-108); a token's value is never sent. */
export interface GithubConnectionView {
  readonly id: string;
  readonly kind: "app" | "token";
  readonly host: string;
  readonly installation_id: number | null;
  readonly account_login: string;
  readonly account_type: string;
  readonly repository_selection: string;
  readonly token_kind: "fine_grained" | "classic" | null;
  readonly token_expires_at: string | null;
  readonly projects: number;
  readonly label: string;
  /** Where on GitHub its repositories and permissions are changed. */
  readonly manage_url: string;
}
/** The organization's GitHub (ADR-108): its connections, requests waiting for an owner, and installations that appeared since. */
export interface OrgGithubView {
  readonly available: boolean;
  /** Whether this platform has an App, so the App's ways are offered. */
  readonly app: boolean;
  readonly connections: readonly GithubConnectionView[];
  readonly waiting: readonly { readonly state: string; readonly target: "organization" | "personal"; readonly requested_at: string; readonly by: string }[];
  readonly appeared: readonly { readonly installation_id: number; readonly account_login: string; readonly account_type: string }[];
}
export interface GithubRepositoryView { readonly full_name: string; readonly name: string; readonly private: boolean; readonly default_branch: string; readonly added: boolean; readonly connection: string; readonly connection_label: string }
/** A connection's check: what it reaches and lacks, and whether it works on one repository. */
export interface GithubConnectionCheck {
  readonly label: string;
  readonly ok: boolean;
  readonly repositories: number;
  readonly permissions: readonly { readonly name: string; readonly need: string; readonly held: string | null; readonly ok: boolean }[];
  readonly repository?: { readonly full_name: string; readonly clone: boolean; readonly push: boolean; readonly pull_requests: boolean };
  readonly expires_at: string | null;
  readonly problems: readonly string[];
  readonly fix: string;
}
export const fetchOrgGithub = (org: string) => jsonCall<OrgGithubView>(`/o/${encodeURIComponent(org)}/api/org/github`, undefined, false);
export const fetchOrgRepositories = (org: string) => jsonCall<{ readonly repositories: readonly GithubRepositoryView[]; readonly problems: readonly { readonly connection: string; readonly detail: string }[] }>(`/o/${encodeURIComponent(org)}/api/org/github/repositories`, undefined, false);
export const addGithubProject = (org: string, repository: string, slug: string, connection?: string) => jsonCall<{ readonly next: string }>(`/o/${encodeURIComponent(org)}/api/org/projects`, { method: "POST", body: JSON.stringify({ repository, ...(slug ? { slug } : {}), ...(connection ? { connection } : {}) }) }, false);
/** Keeps a personal access token as a connection, checked with GitHub first. */
export const addGithubToken = (org: string, token: string, host?: string) => jsonCall<{ readonly connection: GithubConnectionView }>(`/o/${encodeURIComponent(org)}/api/org/github/connections`, { method: "POST", body: JSON.stringify({ token, ...(host ? { host } : {}) }) }, false);
export const removeGithubConnection = (org: string, id: string) => jsonCall<{ readonly outcome: string }>(`/o/${encodeURIComponent(org)}/api/org/github/connections/${encodeURIComponent(id)}`, { method: "DELETE" }, false);
export const checkGithubConnection = (org: string, id: string, repository?: string) => jsonCall<GithubConnectionCheck>(`/o/${encodeURIComponent(org)}/api/org/github/connections/${encodeURIComponent(id)}/check`, { method: "POST", body: JSON.stringify(repository ? { repository } : {}) }, false);
export const withdrawGithubRequest = (org: string, state: string) => jsonCall<{ readonly outcome: string }>(`/o/${encodeURIComponent(org)}/api/org/github/requests/${encodeURIComponent(state)}`, { method: "DELETE" }, false);

/** Deletes the organization, its short name typed back to confirm. */
/** Deletes one project of the organization, its short name typed back (ADR-090): Admins only. */
export const deleteProject = (org: string, projectId: string, confirm: string) => jsonCall<{ readonly slug: string }>(`/o/${encodeURIComponent(org)}/api/org/projects/${encodeURIComponent(projectId)}/delete`, { method: "POST", body: JSON.stringify({ confirm }) }, false);
/** Renames the organization, its display name only. */
export const renameOrganization = (org: string, name: string) => jsonCall<{ readonly from: string; readonly to: string }>(`/o/${encodeURIComponent(org)}/api/org/name`, { method: "POST", body: JSON.stringify({ name }) }, false);
export const deleteOrganization = (org: string, confirm: string) => jsonCall<{ readonly next: string }>(`/o/${encodeURIComponent(org)}/api/org/delete`, { method: "POST", body: JSON.stringify({ confirm }) }, false);
/** The organization's defaults and minimums for its projects (ADR-085, FR-SAAS-11). */
/** A change waiting for the person's signature, in any project of the organization. */
export type { ApprovalItem };
export const fetchOrgApprovals = (org: string) => jsonCall<{ readonly approvals: readonly ApprovalItem[] }>(`/o/${encodeURIComponent(org)}/api/org/approvals`, undefined, false);
/** A pack an organization can require of every project. */
export interface PackOption { readonly id: string; readonly name: string }
export const fetchOrgSettings = (org: string) => jsonCall<OrganizationSettings & { readonly pack_options?: readonly PackOption[] }>(`/o/${encodeURIComponent(org)}/api/org/settings`, undefined, false);
export const saveOrgSettings = (org: string, input: { readonly defaults: OrganizationDefaults; readonly minimums: OrganizationMinimums }) => jsonCall<{ readonly settings: OrganizationSettings }>(`/o/${encodeURIComponent(org)}/api/org/settings`, { method: "PUT", body: JSON.stringify(input) }, false);
export const fetchOrgUsage = (org: string) => jsonCall<OrgUsage>(`/o/${encodeURIComponent(org)}/api/org/usage`, undefined, false);

/** An organization's people, teams, projects and roles. */
export type { OrgView };
export const fetchOrg = () => jsonCall<OrgView>("/api/org");
const orgCall = (path: string, method: string, body: unknown = {}) => jsonCall<{ readonly ok: boolean; readonly id?: string }>(`/api/org${path}`, { method, body: JSON.stringify(body) });
/** Invites a person; a kept invitation whose email could not be sent says so. */
export const orgInvite = (email: string, roles: readonly string[]) => jsonCall<{ readonly ok: boolean; readonly outcome: "invited" | "invited_unsent"; readonly detail?: string }>("/api/org/invitations", { method: "POST", body: JSON.stringify({ email, roles }) });
/** Sends an open invitation again, its link renewed for a week. */
export const orgResendInvitation = (id: string) => jsonCall<{ readonly ok: boolean; readonly email: string }>(`/api/org/invitations/${encodeURIComponent(id)}/resend`, { method: "POST", body: "{}" });
export const orgSetMemberRoles = (accountId: string, roles: readonly string[]) => orgCall(`/members/${encodeURIComponent(accountId)}/roles`, "POST", { roles });
export const orgRemoveMember = (accountId: string) => orgCall(`/members/${encodeURIComponent(accountId)}`, "DELETE");
export const orgSetJoining = (domains: readonly string[], role: string) => orgCall("/joining", "POST", { domains, role });
export const orgCreateTeam = (name: string) => orgCall("/teams", "POST", { name });
export const orgSetMemberSignOffs = (accountId: string, signsFor: readonly string[]) => orgCall(`/members/${encodeURIComponent(accountId)}/sign-offs`, "PUT", { signs_for: signsFor });
export const orgSetTeamSignOffs = (teamId: string, signsFor: readonly string[]) => orgCall(`/teams/${encodeURIComponent(teamId)}/sign-offs`, "PUT", { signs_for: signsFor });
export const orgSetTeamMembers = (teamId: string, members: readonly string[]) => orgCall(`/teams/${encodeURIComponent(teamId)}/members`, "PUT", { members });
export const orgDeleteTeam = (teamId: string) => orgCall(`/teams/${encodeURIComponent(teamId)}`, "DELETE");
/** A project whose repository the platform keeps (ADR-105): for source on no git host, or a project with none yet. */
export const orgCreatePlatformProject = (input: { readonly slug: string; readonly name?: string; /** A new product's idea, planned once the project is set up. */ readonly idea?: string }) => jsonCall<{ readonly ok: boolean; readonly id: string; readonly next: string }>("/api/org/projects", { method: "POST", body: JSON.stringify({ ...input, keep: "platform" }) });
/** A legacy-code project started from its archive: the archive is its first commit, or nothing is made. */
export const orgStartLegacyProject = (input: { readonly slug: string; readonly name?: string; readonly source: { readonly name: string; readonly content_base64: string; readonly code_page: string; readonly record_length?: number; readonly personal_accepted?: string } }) =>
  jsonCall<{ readonly ok: boolean; readonly id: string; readonly next: string; readonly files: number }>("/api/org/projects/legacy", { method: "POST", body: JSON.stringify(input) });
/** Creates a new private repository in the company's GitHub and adds it as a project, where the App may (ADR-105 §3). */
export const orgCreateOnGithub = (input: { readonly name: string; readonly slug?: string; readonly description?: string; readonly connection?: string; readonly idea?: string }) => jsonCall<{ readonly ok: boolean; readonly repository: string; readonly next: string }>("/api/org/projects", { method: "POST", body: JSON.stringify({ ...input, create: "github" }) });
/** Moves a platform-kept repository to an empty GitHub repository, with its history (ADR-105 §4). */
export const orgMoveToGithub = (slug: string, repository: string) => jsonCall<{ readonly ok: boolean; readonly repository: string }>(`/api/org/projects/${encodeURIComponent(slug)}/move`, { method: "POST", body: JSON.stringify({ repository }) });
export const orgCreateProject = (input: { readonly slug: string; readonly name?: string; readonly repo_url: string }) => orgCall("/projects", "POST", input);
export const orgBindRole = (input: { readonly role: string; readonly project_id: string | null; readonly team_id?: string; readonly account_id?: string }) => orgCall("/bindings", "POST", input);
export const orgUnbindRole = (bindingId: string) => orgCall(`/bindings/${encodeURIComponent(bindingId)}`, "DELETE");

/** An organization's single sign-on and the domains it has proved. */
export type { SsoView };
export const fetchSso = () => jsonCall<SsoView>("/api/org/sso");
export const ssoConfigure = (input: Readonly<Record<string, string>>) => jsonCall<{ readonly ok: boolean }>("/api/org/sso", { method: "POST", body: JSON.stringify(input) });
export const ssoRequire = (required: boolean) => jsonCall<{ readonly ok: boolean }>("/api/org/sso/required", { method: "POST", body: JSON.stringify({ required }) });
export const ssoAddDomain = (domain: string) => jsonCall<{ readonly record: string; readonly value: string }>("/api/org/domains", { method: "POST", body: JSON.stringify({ domain }) });
export const ssoVerifyDomain = (domain: string) => jsonCall<{ readonly ok: boolean }>(`/api/org/domains/${encodeURIComponent(domain)}/verify`, { method: "POST", body: "{}" });

/** The platform admin console: read at the root, whatever page asks. */
export type { OrgSummary };
export const fetchAdminMe = () => jsonCall<{ readonly staff: boolean; readonly verified: boolean; readonly email: string; readonly enrolled: boolean; readonly enroll_open: boolean }>("/api/admin/me", undefined, false);
/** A QR code for the staff member's authenticator app, the key to type instead, and the otpauth link. */
export const adminEnroll = () => jsonCall<{ readonly qr: string; readonly key: string; readonly otpauth: string }>("/api/admin/enroll", { method: "POST", body: "{}" }, false);
export const adminEnrollConfirm = (code: string) => jsonCall<{ readonly ok: boolean }>("/api/admin/enroll/confirm", { method: "POST", body: JSON.stringify({ code }) }, false);
export const adminVerify = (code: string) => jsonCall<{ readonly ok: boolean }>("/api/admin/verify", { method: "POST", body: JSON.stringify({ code }) }, false);
export const fetchAdminOrgs = () => jsonCall<{ readonly organizations: readonly OrgSummary[] }>("/api/admin/orgs", undefined, false);
export const adminCreateOrg = (input: { readonly slug: string; readonly name: string; readonly plan: string; readonly admin_email: string }) => jsonCall<{ readonly id: string; readonly emailed: boolean; readonly detail?: string }>("/api/admin/orgs", { method: "POST", body: JSON.stringify(input) }, false);
/** Deletes an organization whole, for terafactory staff, its short name typed back. */
export const adminDeleteOrg = (id: string, confirm: string) => jsonCall<{ readonly ok: boolean; readonly objects: number }>(`/api/admin/orgs/${encodeURIComponent(id)}/delete`, { method: "POST", body: JSON.stringify({ confirm }) }, false);
/** Sends an organization's first invitation again, to its first Admin who is not a member yet. */
export const adminResendInvitation = (id: string) => jsonCall<{ readonly ok: boolean; readonly email: string }>(`/api/admin/orgs/${encodeURIComponent(id)}/resend-invitation`, { method: "POST", body: "{}" }, false);
export const adminChangeOrg = (id: string, input: { readonly status?: string; readonly plan?: string; readonly name?: string }) => jsonCall<{ readonly ok: boolean }>(`/api/admin/orgs/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(input) }, false);
/** A company's request for access from the landing page. */
export interface AccessRequestView { readonly id: string; readonly at: string; readonly name: string; readonly email: string; readonly company: string; readonly team_size: string; readonly note: string }
export const fetchAccessRequests = () => jsonCall<{ readonly requests: readonly AccessRequestView[] }>("/api/admin/access-requests", undefined, false);
export const closeAccessRequest = (id: string, status: "invited" | "dismissed") => jsonCall<{ readonly ok: boolean }>(`/api/admin/access-requests/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ status }) }, false);
/** The platform's GitHub App: from the host's environment, or registered from the console. */
export interface GithubAppView { readonly source: "env" | "registered"; readonly app_id: string; readonly slug: string; readonly html_url: string; readonly owner: string | null; readonly registered_at: string | null }
export const fetchAdminGithub = () => jsonCall<{ readonly app: GithubAppView | null; readonly can_register: boolean }>("/api/admin/github", undefined, false);
export const adminSupport = (id: string, reason: string, minutes: number) => jsonCall<{ readonly next: string }>(`/api/admin/orgs/${encodeURIComponent(id)}/support`, { method: "POST", body: JSON.stringify({ reason, minutes }) }, false);

/** Chooses the project every request is for, and reloads the floor onto it. */
export function chooseProject(name: string): void {
  document.cookie = `tera_project=${encodeURIComponent(name)}; Path=/; SameSite=Lax`;
  window.location.assign("/");
}

/** The project's secrets by name, and those its CI reads; never a value. */
export const fetchSecrets = () => jsonCall<SecretsView>("/api/settings/secrets");
/** Adds or rotates a secret; the value is sent once and never shown again. */
export const setSecret = (name: string, value: string) => jsonCall<{ readonly outcome: "secret_set" }>("/api/actions/secret", { method: "POST", body: JSON.stringify({ name, value }) });
export const removeSecret = (name: string) => jsonCall<{ readonly outcome: "secret_removed" | "no_such_secret" }>("/api/actions/secret", { method: "POST", body: JSON.stringify({ name, remove: true }) });

/** One of the viewer's own sessions, by the short name the server gives it (ADR-089); never the token. */
export interface SessionView {
  readonly ref: string;
  readonly via: string;
  readonly started_at: string;
  readonly last_seen_at: string;
  readonly current: boolean;
}
/** The viewer's sessions, this one marked, and how recently they must have signed in for a guarded action. */
export const fetchSessions = () => jsonCall<{ readonly sessions: readonly SessionView[]; readonly step_up_minutes: number }>("/api/sessions");
/** Ends one of the viewer's own sessions. */
export const revokeSession = (ref: string) => jsonCall<{ readonly ok: boolean }>("/api/sessions/revoke", { method: "POST", body: JSON.stringify({ ref }) });

/** The viewer's own notification preference, and what their roles are told about. */
export interface NotificationsView {
  readonly allowed: readonly string[];
  readonly preference?: { readonly via: "slack" | "email" | "none"; readonly address: string; readonly events: readonly string[] };
}
export const fetchNotifications = () => jsonCall<NotificationsView>("/api/me/notifications");
export const saveNotifications = (input: { readonly via: string; readonly address: string; readonly events: readonly string[] }) => jsonCall<{ readonly preference: NotificationsView["preference"] }>("/api/me/notifications", { method: "POST", body: JSON.stringify(input) });
