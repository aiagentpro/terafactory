// The floor server (design.md §8.2, §13.1-§13.6). Serves the prebuilt
// client, the viewer's floor view (snapshot and live stream), and cursor
// replay and Server-Sent Events over the per-run logs: a consumer that
// disconnects resumes from its last event_id and loses and duplicates
// nothing (FR-EVENT-03). Localhost by default; Host and Origin are checked
// on every request so a page on another origin cannot read or drive the
// floor (DNS rebinding, CSRF).

import { ideaOf, planKeptIdea, ProductIdeaError, redescribeIdea } from "../services/product-idea.ts";
import { discardPlan, PlanDiscardError } from "../services/plan-discard.ts";
import { waitForLine } from "../loop/line.ts";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileEventSource, type FloorEventSource } from "./event-source.ts";
import type { projectFactoryState } from "../readmodel/project.ts";
import { foldCache } from "../readmodel/fold-cache.ts";
import { extensions } from "../extension/registry.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import { localBanner, windowWords, type FloorSignIn, type Identity } from "./auth.ts";
import { AuthzDeniedError, PERSONAS, anyRoleGrants, authorizeAction, eventReadable, fieldClassOfEvent, runVisible, type Subject } from "./authz.ts";
import { BacklogError, createAndTake, fetchBacklog, NO_TRACKER_YET, takenKeys, takeIntoFactory, waitingTicket, withoutTaken, type BacklogTracker } from "../services/backlog.ts";
import { IntakeDrafts } from "./intake-drafts.ts";
import { ConnectionError, type ConnectionInput, type ConnectionsView, type Discovery } from "../services/connections.ts";
import { SigningSetupError, type SigningStatus } from "../certify/signing-setup.ts";
import { ControlError, addWorkNow, recordLineRestart, recoverNow, resumeFixedBaseNow, resumeLineNow, stopLineNow, stopUnitNow, type ControlDeps, type WorkCriterion } from "../services/control.ts";
import { criteriaForTicket, ticketText } from "../loop/traceability.ts";
import type { Persona, RecoveryAction } from "../types/generated/vocabulary.ts";
import { recordCodeDownload, recordSensitiveRead, SENSITIVE_CLASS_OF, type SensitiveFieldClass } from "./audit.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import { floorViewFor, floorVisible } from "./view.ts";
import { subjectFor } from "./relationships.ts";
import { defaultBranchOf, lineNow, policyView, shellView, type FloorContext } from "./floor-api.ts";
import { buildGitView, commitDetail } from "./git-view.ts";
import { codeArchive, codeFile, codeTree, resolveCodeRef } from "./code-view.ts";
import { buildHistory, recordDetail, recordTamperCheck } from "./history.ts";
import { search } from "./search.ts";
import { buildExport, ExportError } from "../services/export.ts";
import { portfolioView, type ProjectRef } from "./portfolio.ts";
import { buildAgentsView } from "./agents.ts";
import { DEFAULT_TELEMETRY_WINDOW_DAYS, loadConfig } from "../config/config-loader.ts";
import { dismissLesson, LessonsError, listLessons, promoteLesson } from "../services/lessons.ts";
import { redactText } from "../harness/redaction.ts";
import { publishLessons } from "../services/lessons-publish.ts";
import { auditorView, qaView } from "./persona.ts";
import { buildTeamView, integrityFindings, teamVisible } from "./team.ts";
import { recordOperatorAction } from "./audit.ts";
import { unitDetailCache, warmUnitDiffs, withApproval, withLimitRaise } from "./unit-detail.ts";
import { limitRaiseFor } from "../services/limit-raise.ts";
import { projectChecklist } from "./onboarding.ts";
import { projectRun } from "./project-run.ts";
import { describeAgentCredentials } from "../services/agent-credentials.ts";
import { describeAgentSetup, setUpAgent } from "../services/agent-setup.ts";
import { managedFilePath, settingsManaged } from "../config/managed-settings.ts";
import { serverTiming } from "./server-timing.ts";
import { backlogCache, BACKLOG_FRESH_MS, fileBacklogStore } from "./backlog-cache.ts";
import type { ConfigChangeActor } from "../services/config-commit.ts";
import { SettingsError, type SettingsInput, type SettingsView } from "../services/settings.ts";
import { exceptionFor, SecurityExceptionError } from "../services/security-exceptions.ts";
import type { ComplianceView } from "../services/compliance.ts";
import type { LoadedPack } from "../packs/load.ts";
import { PeopleError, type MembershipInput, type PeopleView } from "../services/people.ts";
import { chooseSetupBase, exampleStatus, planDepsWithRules, planSetupDefaults, runExampleSetup, runSetup, setupStatus, SetupError, type ExampleDeps, type PlanDeps } from "../services/setup.ts";
import { SETTINGS_AGENTS } from "../services/settings.ts";
import type { AgentReadiness } from "../harness/readiness.ts";
import type { AgentCatalog } from "../services/model-catalog.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { isAppRoute, SECURITY_HEADERS, defaultClientDir, serveAsset, servePage } from "./static.ts";
import type { CriteriaDraft, DraftTicket } from "../services/criteria-draft.ts";
import type { ChecksDraft } from "../services/checks-draft.ts";
import type { NarrativeDraft } from "../services/narrative.ts";
import type { FloorBootstrap } from "../services/bootstrap-control.ts";
import { policyRefresher, policyStatus, publishDirect, publishPolicy, type PolicyPublication } from "../services/policy-publish.ts";
import { AttestationError } from "../certify/attestation.ts";
import type { AwaitingApproval } from "../services/sign-control.ts";
import { planInProgress, planInReview, planningProgress, ProductPlanError, productPlanStatus, withAskedWords, withStories, type ProductPlanStart } from "../services/product-plan.ts";
import { PLAN_UNIT_PREFIX, queuedWork } from "../loop/factory-queue.ts";
import { queuedIds } from "../loop/factory-queue.ts";
import { documentText, isBinaryDocument, MAX_DOCUMENT_BYTES } from "../services/document-text.ts";
import { answerInConversation, askInConversation, attachDocument, conversationOf, conversationPrompt, conversationsOf, floorSummary, markPlanned, repositoryDocuments, requirementsOf, type AskAnswer, type DocumentGiven } from "../services/conversation.ts";

import { cachedProbes, serverHealth, type HealthProbes } from "./health.ts";
import { AgentCredentialError, type AgentCredentialInput, type AgentCredentialView } from "../services/agent-credentials.ts";
import { chooseAgentStep, CredentialStoreError } from "../secrets/credential-store.ts";
import { ProjectSecretError, type SecretsView } from "../services/project-secrets.ts";
import { defaultEvents, NotifyPreferenceError, readPrefs, savePreference } from "../audit/people-notify.ts";
import type { CredentialProbe } from "../harness/agent-credentials.ts";
import { hasNoCode } from "../services/repo-survey.ts";

/** How often an open stream re-reads its run's log. Well under the 2 s event-to-visible budget (NFR-PERF-01). */
/** Runs a line-wide control; its "nothing to do" refusal is an empty list here, any other failure is thrown. */
function nothingToDoIsEmpty(act: () => string[]): string[] {
  try {
    return act();
  } catch (err) {
    if (err instanceof ControlError && err.failure_mode === "control.nothing_to_do") return [];
    throw err;
  }
}

export const STREAM_POLL_MS = 250;
/** Comment line sent on an idle stream so proxies do not close it; most idle timeouts are 30 s or more. */
export const STREAM_HEARTBEAT_MS = 15_000;
export const DEFAULT_PORT = 7433;
/** The floor stream re-sends the view this often even when nothing happened; the client calls a view older than three of these stale. */
export const FLOOR_REFRESH_MS = 10_000;
/** Actions that change nothing the tracker lists; any other action may add, move or return a ticket, so the next backlog read asks the tracker. */
/** Whether a POST changes nothing the tracker lists: the core's actions, and those a registered extension names. */
function backlogUntouched(path: string): boolean {
  return BACKLOG_UNTOUCHED.test(path) || extensions.backlogUntouched().has(path.replace(/^\/api\/actions\//, ""));
}
const BACKLOG_UNTOUCHED = /^\/api\/(settings\b|bootstrap(\/stream)?$|actions\/(setup|setup-example|setup-base|settings|require-certify|secret|people|lesson|line|export|draft-checks|draft-narrative|approve-narrative|bootstrap-run|bootstrap-raise|bootstrap-apply|bootstrap-dismiss|sign-control|describe-product|grant-exception|clarify|answer)$)/;

/** The actions that change policy, people, secrets or connections, sign a control or grant an exception: each needs a recent sign-in (ADR-089). Stopping or restarting the line is guarded where its scope is read. */
const STEP_UP_ACTIONS = /^\/api\/actions\/(setup|setup-example|setup-base|settings|security-exception|require-certify|secret|people|line|bootstrap-apply|connect|connect-test|connect-discover|signing|connect-forget-github-token|agent-credential|agent-credential-forget|sign-control|grant-exception|compliance)$/;

/** The packs switched on, for an export's kept documents; none when the config cannot be read, which its own pages report. */
async function packsOn(consumerRoot: string): Promise<readonly LoadedPack[]> {
  try {
    return (await loadConfig(consumerRoot, terafactoryRoot())).packs;
  } catch {
    return [];
  }
}

// A pack's id, as its manifest pattern has it.
const PACK_ID = /^[a-z][a-z0-9-]*$/;
export type FloorFailure = "floor.not_found" | "floor.unknown_cursor" | "floor.forbidden_origin" | "floor.unauthenticated" | "floor.internal_error" | "floor.bad_request" | "floor.tamper_unavailable" | "floor.step_up_required" | "authz.denied";

export interface FloorServerOptions {
  readonly consumerRoot: string;
  /** Sessions and sign-in; every /api route needs a signed-in identity. */
  readonly auth: FloorSignIn;
  /** The Team Server project this floor serves, so a person's roles on it apply. */
  readonly project?: string;
  /** The health probes behind /api/health; the agents' and Docker's own CLIs by default. */
  readonly healthProbes?: HealthProbes;
  /** Hostnames the Host header may name; localhost names by default. */
  readonly allowedHosts?: readonly string[];
  readonly now?: () => Date;
  readonly pollMs?: number;
  /** Where events are read: the project's run logs by default, the platform's database there. */
  readonly events?: FloorEventSource;
  readonly heartbeatMs?: number;
  /** How often the floor stream re-sends the view with no new events, so "today" windows roll and a stalled server is visible as stale. */
  readonly refreshMs?: number;
  /** The built client; defaults to factory/floor in the package. */
  readonly clientDir?: string;
  /** `factory.wip_limits.per_station` from the project's policy, for the WIP chips. */
  readonly wipLimits?: Readonly<Record<string, number>>;
  /** The closed action set's dependencies; without them the action routes answer 503. */
  readonly controls?: FloorControls;
  /** Project facts for the shell and the policy view; without them those read "not recorded". */
  readonly context?: FloorContext;
  /** Repositories the team and portfolio scopes roll up (floor.projects, paths resolved). */
  readonly projects?: readonly ProjectRef[];
  /** The Connections page; without it the page reads "not available". */
  readonly connections?: FloorConnections;
  /** The Settings page; without it the page reads "not available". */
  readonly settings?: FloorSettings;
  /** Setup mode: the repository has no agentic.config.yaml yet, so only setup is served; `onDone` runs once it is set up. */
  readonly setup?: { readonly onDone: () => void; /** Where the example project is read from; the installed package by default. */ readonly terafactoryRoot?: string; readonly example?: ExampleDeps; /** Probes for the defaults setup decides; this machine's by default. */ readonly defaults?: PlanDeps };
}

/** A regulatory pack's setup on Settings (ADR-099); every write names the person. */
export interface FloorCompliance {
  readonly describe: (pack: string) => Promise<ComplianceView>;
  readonly start: (pack: string, who: ConfigChangeActor) => Promise<void>;
  readonly save: (pack: string, settings: Record<string, unknown>, who: ConfigChangeActor) => Promise<void>;
  readonly draft: (pack: string, who: ConfigChangeActor) => Promise<{ readonly drafted: readonly string[]; readonly by: string }>;
  readonly edit: (pack: string, document: string, text: string, who: ConfigChangeActor) => Promise<number>;
  readonly confirm: (pack: string, document: string, version: number, who: ConfigChangeActor) => Promise<void>;
  /** Answers every part a version leaves for the provider, in order, and confirms the result in one step. */
  readonly answer: (pack: string, document: string, version: number, answers: readonly string[], who: ConfigChangeActor) => Promise<number>;
  readonly turnOn: (pack: string, who: ConfigChangeActor) => Promise<void>;
  readonly off: (pack: string, who: ConfigChangeActor) => Promise<void>;
  readonly raise: (pack: string, need: string, who: ConfigChangeActor) => Promise<{ readonly ok: boolean; readonly ticket?: string; readonly detail?: string }>;
}

/** The Settings page's reads and writes; each re-reads the project's config. */
export interface FloorSettings {
  readonly describe: () => Promise<SettingsView>;
  /** The settings in force as an agentic.config.yaml that runs the same project locally. */
  readonly download?: () => string;
  readonly save: (input: SettingsInput, who: ConfigChangeActor) => Promise<{ readonly changed: readonly string[]; readonly committed: boolean; readonly settings_version?: number; readonly published?: PolicyPublication }>;
  /** The project's agent drafts the checks, read-only, for the person to approve; absent on floors built before it. */
  readonly draftChecks?: () => Promise<ChecksDraft>;
  /** The project's agent drafts the codebase narrative, read-only, for the person to approve. */
  readonly draftNarrative?: () => Promise<NarrativeDraft>;
  /** Writes the approved narrative into AGENTS.md and commits it naming who approved it. */
  readonly approveNarrative?: (narrative: string, who: ConfigChangeActor) => Promise<{ readonly committed: boolean; readonly published?: unknown }>;
  /** The project's bootstrap: its proven recipe, baseline and findings, and the actions on them (BOOT.3, BOOT.4). */
  readonly bootstrap?: FloorBootstrap;
  /** A regulatory pack's setup (ADR-099): what the repository shows, the documents terafactory keeps, and turning the pack on. */
  readonly compliance?: FloorCompliance;
  /** One agent's readiness now; absent on floors built before it. */
  readonly agent?: (agent: string) => Promise<AgentReadiness>;
  /** Makes the default branch require terafactory/certify before a merge, on the git host; absent where the host cannot be asked. */
  readonly requireCertify?: (who: ConfigChangeActor) => Promise<{ readonly ok: boolean; readonly detail: string }>;
  /** Each agent's models and efforts, read from the agent; `refresh` reads again now. */
  readonly models?: (refresh: boolean) => Promise<Readonly<Record<string, AgentCatalog>>>;
  /** The project's secrets for its checks: named, set and removed, never read back. */
  readonly secrets?: {
    readonly describe: () => Promise<SecretsView>;
    readonly set: (name: string, value: string, who: { readonly id: string }) => Promise<void>;
    readonly remove: (name: string, who: { readonly id: string }) => Promise<boolean>;
  };
  /** Who may sign in and with which roles; absent on floors built before it. */
  readonly people?: {
    readonly describe: () => Promise<PeopleView>;
    /** `mappings`: GitHub teams, identity-provider groups and custom roles; each absent is left as it is. */
    readonly save: (members: unknown, who: ConfigChangeActor, mappings?: MembershipInput) => Promise<{ readonly changed: readonly string[]; readonly committed: boolean; readonly published?: PolicyPublication }>;
  };
}

/** What the Connections page reads and writes; built from the project by cli/floor.ts. */
export interface FloorConnections {
  readonly describe: () => Promise<ConnectionsView & { readonly signing: SigningStatus; readonly agents?: readonly AgentCredentialView[] }>;
  readonly test: (input: ConnectionInput) => Promise<{ readonly ok: boolean; readonly detail: string }>;
  /** What the typed login can see, and the settings it implies; optional for floors built before it. */
  readonly discover?: (input: ConnectionInput) => Promise<Discovery>;
  readonly save: (input: ConnectionInput, who: ConfigChangeActor) => Promise<{ readonly changed: readonly string[]; readonly committed: boolean; readonly note: string; readonly published?: PolicyPublication }>;
  readonly initSigning: (who: ConfigChangeActor) => Promise<{ readonly keyId: string; readonly committed: boolean; readonly published?: PolicyPublication }>;
  /** Removes the GH_TOKEN saved in .env, so the person's own gh sign-in is used again (ADR-066 D6); absent on floors built before it. */
  readonly forgetGithubToken?: () => Promise<{ readonly removed: boolean }>;
  /** The controls as the saved connection now makes them, so the next request uses it without a restart. */
  readonly reloadControls: () => Promise<FloorControls | undefined>;
  /** The shell facts (trackers, project) as the saved connection now makes them. */
  readonly reloadContext: () => Promise<FloorContext>;
  /** Each agent's own model-provider credential: saved only once its provider accepts it, never read back. */
  readonly agentCredentials?: {
    readonly save: (input: AgentCredentialInput, who: { readonly id: string }) => Promise<CredentialProbe>;
    readonly forget: (agent: string) => boolean;
  };
}

export interface FloorControls {
  readonly deps: ControlDeps;
  /** Starts `terafactory run` in the background when no loop is running; returns its pid or why not. */
  readonly startLine?: () => { readonly ok: true; readonly pid: number } | { readonly ok: false; readonly detail: string };
  readonly endLine?: () => { readonly ok: true; readonly pid: number } | { readonly ok: false; readonly reason: "not_running" | "other_host"; readonly detail: string };
  /** Files, or links, the fix for the check that halted a unit baseline_failing (D1). */
  readonly fileFix?: (who: Identity, unitId: string) => Promise<{ readonly fix: string; readonly created: boolean }>;
  /** Adds a clarification to a unit's ticket. */
  readonly clarify?: (who: Identity, unitId: string, text: string) => Promise<void>;
  /** Answers the questions a unit's builder stopped with and takes its correct_input recovery; returns the effect. */
  readonly answer?: (who: Identity, unitId: string, text: string) => Promise<string>;
  /** Grants a baseline exception for the check that halted a unit baseline_failing (ADR-069). */
  readonly grantException?: (who: Identity, unitId: string) => Promise<{ readonly gate: string; readonly fix: string; readonly effective: boolean }>;
  /** Attests a pack control's rule for a unit's revision; refused unless `who` holds the role the control names. */
  readonly signControl?: (who: Identity, unitId: string, ruleId: string, note?: string) => Promise<{ readonly role: string; readonly outcome: string }>;
  /** Plans a new product from its description into the team's backlog, once. */
  /** `confirmed`: the person says these words are what to build, after a plan read them as no product (ADR-109). */
  readonly describeProduct?: (who: Identity, description: string, confirmed?: boolean, /** Where it was asked for, for the plan's record (ADR-111). */ requested?: string) => Promise<ProductPlanStart>;
  /** Answers a conversation's turn with the project's agent, read-only (ADR-111). */
  readonly askAgent?: (key: string, prompt: string) => Promise<AskAnswer>;
  /** Approves the criteria the inspector drafted for a unit; refused unless they were drafted. */
  readonly approveCriteria?: (who: Identity, unitId: string) => Promise<{ readonly outcome: string }>;
  /** Units held for sign-offs, each with the roles it still waits for, under the trusted policy's packs. */
  readonly awaitingSignOff?: () => Promise<ReadonlyMap<string, readonly string[]>>;
  /** The units held for sign-offs, with whether a signature is all they lack. */
  readonly awaitingApproval?: () => Promise<ReadonlyMap<string, AwaitingApproval>>;
  /** Units the person signed a control on, from intact attestations. */
  readonly signedBy?: (whoId: string) => Promise<ReadonlySet<string>>;
  /** Gives a halted unit's ticket back to the backlog, ending the unit. */
  readonly giveBack?: (who: Identity, unitId: string, reason: string) => Promise<{ readonly unit: string; readonly outcome: string }>;
  /** Merges a first change held because no check existed yet, in a project with no git host (ADR-110). */
  readonly mergeFirstChange?: (who: Identity, unitId: string) => Promise<{ readonly unit: string; readonly commit: string }>;
  /** Files the fix for a required check the default branch fails, before any ticket ran into it (R1). */
  readonly fileBaseFix?: (who: Identity, gate: string) => Promise<{ readonly fix: string; readonly created: boolean }>;
  /** Verifies the audit trail, then stops the loop on this machine (killing a hung one) and starts it again. */
  readonly restartLine?: () => Promise<{ readonly ok: true; readonly pid: number } | { readonly ok: false; readonly failure_mode: string; readonly detail: string }>;
  readonly tracker: { readonly kind: string; readonly kanbanPath: string; readonly activeState: string; readonly keyPrefix: string; readonly assignee?: string; readonly backlogStates: readonly string[]; readonly projectKey?: string; /** WORKFLOW.md's terminal states: a blocker in one no longer holds a backlog ticket. */ readonly terminalStates?: readonly string[] };
  readonly policyDigest?: string;
  /** Drafts acceptance criteria for a ticket with the project's agent, read-only, in the background as it is sent to the factory; absent when no agent is chosen. */
  readonly draftCriteria?: (ticket: DraftTicket) => Promise<CriteriaDraft>;
  /** The check a new criterion names by default, from the policy as it is now (config/checks.ts proofCheck). */
  readonly proofCheck?: () => Promise<string | null>;
  /** Why criteria a person wrote cannot be proven as they name their proof, from the policy as it is now; empty when they can. */
  readonly criteriaProblems?: (criteria: readonly WorkCriterion[]) => Promise<string[]>;
}

/** Whether `who` signs for some role, may sign, and does not already see every active unit: only then do sign-offs widen what they see. */
function signsWithoutSeeingAll(who: Identity): boolean {
  return (who.signs_for ?? []).length > 0 && anyRoleGrants("sign_control", who.roles, {}) && !anyRoleGrants("all_active_units", who.roles, {});
}

/** The units held for a sign-off role `who` holds. */
async function signableUnits(who: Identity, controls: FloorControls | undefined): Promise<ReadonlySet<string>> {
  if (!controls?.awaitingSignOff || !signsWithoutSeeingAll(who)) return new Set();
  const roles = who.signs_for ?? [];
  const waiting = await controls.awaitingSignOff();
  return new Set([...waiting].filter(([, needed]) => needed.some((r) => roles.includes(r))).map(([unitId]) => unitId));
}

/** The units `who` signed: still readable at the report's level after the sign-off. */
async function signedUnits(who: Identity, controls: FloorControls | undefined): Promise<ReadonlySet<string>> {
  if (!controls?.signedBy || !signsWithoutSeeingAll(who)) return new Set();
  return controls.signedBy(who.id);
}

/** The project's tracker as the backlog and intake use it, from its controls. */
export function backlogTracker(controls: Pick<FloorControls, "tracker">): BacklogTracker {
  const t = controls.tracker;
  return { kind: t.kind, kanbanPath: t.kanbanPath, backlogStates: t.backlogStates, activeState: t.activeState, ...(t.assignee ? { assignee: t.assignee } : {}), ...(t.projectKey ? { projectKey: t.projectKey } : {}), ...(t.terminalStates ? { terminalStates: t.terminalStates } : {}) };
}

/** A requirements document from an action body: a repository path, an upload's text, or an upload's bytes (base64) read to text, as a Word or PDF file is. */
async function documentGiven(body: Record<string, unknown>): Promise<DocumentGiven> {
  if (typeof body.path === "string") return { kind: "repository", path: body.path };
  const name = String(body.name ?? "");
  if (typeof body.data === "string") return { kind: "upload", name, text: await documentText(name, Buffer.from(body.data, "base64")) };
  if (isBinaryDocument(name)) throw new ControlError(`${name} is sent as its file, not as text`, "control.bad_criterion");
  return { kind: "upload", name, text: String(body.text ?? "") };
}

/** Criteria from an action body: none, a list of given/when/then/check (and test) texts, or null when malformed. */
function criteriaOf(raw: unknown): WorkCriterion[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((c): c is Record<string, unknown> => typeof c === "object" && c !== null && ["given", "when", "then", "check"].every((k) => typeof (c as Record<string, unknown>)[k] === "string"))) return null;
  return raw.map((c) => ({ given: String(c.given), when: String(c.when), then: String(c.then), check: String(c.check), ...(typeof c.test === "string" ? { test: c.test } : {}) }));
}

/** A JSON action body is a few fields; anything larger is not one. */
// A sign-off's note: what the person read, in a sentence or two; longer belongs in the document signed.
const MAX_SIGN_NOTE = 2_000;
// A backlog card shows the first lines of a ticket's description; past this the rest is cut.
const BACKLOG_BRIEF_CHARS = 600;

/** `text` cut to what a backlog card can show. */
export function briefText(text: string | null): string | null {
  return text === null || text.length <= BACKLOG_BRIEF_CHARS ? text : `${text.slice(0, BACKLOG_BRIEF_CHARS)}…`;
}
// The windows the team view reads over, in days: a week and a month.
const TEAM_WINDOWS: ReadonlySet<string> = new Set(["7", "30"]);
const MAX_ACTION_BYTES = 16_384;
// An Ask message with its document: the largest file Ask reads, base64-encoded, and the JSON around it.
const MAX_ASK_ACTION_BYTES = Math.ceil(MAX_DOCUMENT_BYTES * 4 / 3) + 16_384;
/** A code download that takes longer than this is stopped: a large repository zips in seconds on the platform's disk. */
const CODE_ARCHIVE_TIMEOUT_MS = 5 * 60_000;
const RECOVERY_ACTIONS: ReadonlySet<string> = new Set(["resume", "repair_environment", "correct_input", "change_policy", "supersede_revision"]);

export async function readJson(req: IncomingMessage, maxBytes = MAX_ACTION_BYTES): Promise<Record<string, unknown> | undefined> {
  // Only JSON: a cross-site form cannot send it without a CORS preflight this server never grants.
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return undefined;
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxBytes) return undefined;
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]"];

/**
 * Streams a git command's stdout as the response (ADR-114): a download too
 * large to hold in memory. A failure after the headers are sent ends the
 * response short, so the client never takes a partial file for a whole one.
 */
function streamGit(req: IncomingMessage, res: ServerResponse, args: readonly string[], cwd: string, headers: Record<string, string>): void {
  const child = spawn("git", [...args], { cwd, stdio: ["ignore", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill("SIGKILL"), CODE_ARCHIVE_TIMEOUT_MS);
  res.writeHead(200, headers);
  child.stdout.pipe(res, { end: false });
  child.on("error", () => res.destroy());
  child.on("close", (code) => {
    clearTimeout(timer);
    if (code === 0) res.end();
    else res.destroy();
  });
  req.on("close", () => child.kill("SIGKILL"));
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

export function sendError(res: ServerResponse, status: number, failure: FloorFailure, detail: string, runId: string | null = null): void {
  sendJson(res, status, { ok: false, failure_mode: failure, trace_id: newTraceId(), run_id: runId, detail, recovery_actions: [] });
}

/** Events strictly after `cursor`; the whole log when `cursor` is null. Undefined when the cursor names no event in the log. */
export function eventsAfter(events: readonly EventEnvelope[], cursor: string | null): EventEnvelope[] | undefined {
  if (cursor === null) return [...events];
  const at = events.findIndex((e) => e.event_id === cursor);
  return at === -1 ? undefined : events.slice(at + 1);
}

function hostAllowed(req: IncomingMessage, allowed: readonly string[]): boolean {
  const host = req.headers.host;
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
  return allowed.includes(name);
}

function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  // Same-origin navigations and non-browser clients send no Origin; a browser page elsewhere does.
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** Changes whenever any run log or the index is appended to: size and mtime of each file. */
function writeEvent(res: ServerResponse, e: EventEnvelope): void {
  res.write(`id: ${e.event_id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
}

/** The audited field class an event's payload belongs to, if any (transcript, full evidence, policy). */
function sensitiveClass(e: EventEnvelope): SensitiveFieldClass | undefined {
  const cap = fieldClassOfEvent(e.type);
  return cap === undefined ? undefined : SENSITIVE_CLASS_OF[cap];
}

function stream(req: IncomingMessage, res: ServerResponse, runId: string, cursor: string | null, readable: (e: EventEnvelope) => boolean, audit: (c: SensitiveFieldClass) => void, opts: { readonly events: FloorEventSource; readonly pollMs: number; readonly heartbeatMs: number }): void {
  const at = cursor === null ? -1 : opts.events.run(runId).findIndex((e) => e.event_id === cursor);
  if (cursor !== null && at === -1) return sendError(res, 409, "floor.unknown_cursor", `no event ${cursor} in run ${runId}`, runId);
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
  // Index into the log of the next event to send; the log only ever grows (append-only).
  let sent = at + 1;
  const audited = new Set<SensitiveFieldClass>();
  const flush = (): void => {
    const all = opts.events.run(runId);
    // Withheld events still advance the cursor: resuming never re-sends or re-examines them.
    for (; sent < all.length; sent++) {
      const e = all[sent]!;
      if (!readable(e)) continue;
      const c = sensitiveClass(e);
      // Recorded once per class per connection, before the first such event leaves.
      if (c !== undefined && !audited.has(c)) {
        audit(c);
        audited.add(c);
      }
      writeEvent(res, e);
    }
  };
  flush();
  const poll = setInterval(() => void opts.events.refresh().then(flush, () => undefined), opts.pollMs);
  const beat = setInterval(() => res.write(": keep-alive\n\n"), opts.heartbeatMs);
  const stop = (): void => {
    clearInterval(poll);
    clearInterval(beat);
  };
  req.on("close", stop);
  res.on("close", stop);
}

/** Builds the floor HTTP server. The caller listens on it; binding beyond localhost needs TLS and OIDC (design.md §13.1). */
export function createFloorServer(options: FloorServerOptions): Server {
  return createServer(createFloorHandler(options));
}

/** The floor's request handler, for an HTTP or HTTPS server alike. */
/** /api/me's local sign-in label and its action, if any, for this person's role (FR-PERSONA-02). */
function bannerFor(identity: Identity, managesPeople: boolean, setupCode: boolean): { readonly banner: string; readonly banner_action?: { readonly label: string; readonly href: string } } {
  const b = localBanner(identity, managesPeople, setupCode);
  return { banner: b.text, ...(b.action ? { banner_action: b.action } : {}) };
}

export function createFloorHandler(options: FloorServerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const opts = {
    consumerRoot: options.consumerRoot,
    auth: options.auth,
    allowedHosts: options.allowedHosts ?? LOCAL_HOSTS,
    now: options.now ?? (() => new Date()),
    pollMs: options.pollMs ?? STREAM_POLL_MS,
    heartbeatMs: options.heartbeatMs ?? STREAM_HEARTBEAT_MS,
    clientDir: options.clientDir ?? defaultClientDir(),
    wipLimits: options.wipLimits ?? {},
    controls: options.controls,
    context: options.context,
    projects: options.projects ?? [],
    connections: options.connections,
    settings: options.settings,
    setup: options.setup,
    refreshMs: options.refreshMs ?? FLOOR_REFRESH_MS,
    healthProbes: cachedProbes(options.healthProbes),
  };
  const drafts = new IntakeDrafts();
  // Parsed events kept between requests, each run's log read only from where the last request stopped.
  const events = options.events ?? fileEventSource(options.consumerRoot);
  const loadEvents = (_root: string): EventEnvelope[] => events.all();
  // The tracker's backlog, kept and refreshed behind the page, so many people on the floor make one tracker call, not one each.
  const backlog = backlogCache(() => (options.now ?? (() => new Date()))().getTime(), BACKLOG_FRESH_MS, fileBacklogStore(join(options.consumerRoot, ".terafactory", "runtime", "backlog.json")));
  if (options.controls) {
    const tracker = backlogTracker(options.controls);
    backlog.warm(JSON.stringify(tracker), () => fetchBacklog(options.consumerRoot, tracker));
  }
  // The floor's fold is kept while the events are the same.
  const fold = foldCache();
  const unitDetail = unitDetailCache();
  const refreshPolicy = policyRefresher(options.consumerRoot);
  return (req, res) => {
    // Any action may take or add a ticket: the next read asks the tracker again.
    if (req.method === "POST" && !backlogUntouched(req.url?.split("?")[0] ?? "")) backlog.dirty();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    // The floor answers from its events as they are now: a database source catches up first.
    void events.refresh().then(() => route(req, res)).catch((e: unknown) => {
      if (!res.headersSent) sendError(res, 500, "floor.internal_error", e instanceof Error ? e.message : String(e));
    });
  };

  async function routeSetup(req: IncomingMessage, res: ServerResponse, url: URL, identity: Identity, setup: NonNullable<FloorServerOptions["setup"]>): Promise<void> {
    const mayConfigure = anyRoleGrants("configure_policy", identity.roles, {});
    if (req.method === "GET" && url.pathname === "/api/me") {
      return sendJson(res, 200, {
        id: identity.id, roles: identity.roles, provider: identity.provider, ...(identity.provider === "local" ? bannerFor(identity, mayConfigure, opts.auth.setupCodeRequired) : {}),
        actions: { stop_unit: false, stop_line: false, recover: false, add_work: false, export: false, connect: false, configure: mayConfigure }, setup_required: true,
      });
    }
    if (url.pathname === "/api/setup" || url.pathname === "/api/actions/setup" || url.pathname === "/api/actions/setup-example" || url.pathname === "/api/actions/setup-base") {
      if (!mayConfigure) return sendError(res, 403, "authz.denied", `${identity.id} may not set this repository up (configure_policy)${identity.roles.includes("admin") && !identity.roles.includes("engineering_lead") ? ": an Engineering Lead sets a repository up; an Admin gives themselves that role under People" : ""}`);
      const packageRoot = setup.terafactoryRoot ?? terafactoryRoot();
      if (req.method === "GET" && url.pathname === "/api/setup") {
        const status = setupStatus(opts.consumerRoot);
        // What setup would decide by itself, shown before anything is written.
        const decisions = status.git ? planSetupDefaults(opts.consumerRoot, packageRoot, await planDepsWithRules(opts.consumerRoot, packageRoot, setup.defaults)).decisions : [];
        return sendJson(res, 200, { ...status, decisions, example: exampleStatus(opts.consumerRoot, packageRoot, setup.example), ...(setup.defaults?.hosted ? { hosted: true } : {}) });
      }
      if (req.method !== "POST" || url.pathname === "/api/setup") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const agents: readonly string[] = [...SETTINGS_AGENTS, "none"];
      if (url.pathname.endsWith("/setup-example") && (!agents.includes(String(body.agent)) || typeof body.sign !== "boolean")) {
        return sendError(res, 400, "floor.bad_request", `setup-example takes agent (${agents.join(", ")}) and sign (true or false)`);
      }
      // The branch setup works from and certification trusts, chosen from origin's.
      if (url.pathname === "/api/actions/setup-base") {
        try {
          const status = chooseSetupBase(opts.consumerRoot, body.base);
          return sendJson(res, 200, { ...status, decisions: planSetupDefaults(opts.consumerRoot, packageRoot, await planDepsWithRules(opts.consumerRoot, packageRoot, setup.defaults)).decisions, example: exampleStatus(opts.consumerRoot, packageRoot, setup.example), ...(setup.defaults?.hosted ? { hosted: true } : {}) });
        } catch (e) {
          if (e instanceof SetupError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
          throw e;
        }
      }
      try {
        const who = { id: identity.id, roles: identity.roles };
        // The example lands on the board, ready to build; a person's own repository goes on to Connections.
        const done = url.pathname.endsWith("/setup-example")
          ? { ...(await runExampleSetup(opts.consumerRoot, packageRoot, who, { agent: body.agent as (typeof SETTINGS_AGENTS)[number] | "none", sign: body.sign as boolean }, setup.example)), next: "/" }
          : await (async () => {
            // The platform signs people in itself: no sample sign-ins there.
            const direct = body.direct === true;
            const done = await runSetup(opts.consumerRoot, who, typeof body.name === "string" ? body.name : undefined, planSetupDefaults(opts.consumerRoot, packageRoot, await planDepsWithRules(opts.consumerRoot, packageRoot, setup.defaults)), body.sample_people === true && !setup.defaults?.hosted, direct);
            // The setup is policy: it reaches the branch the certifier trusts, as a pull request, or pushed straight to it when asked.
            // The idea given when the project was started is planned now that its policy is written; the line takes it once an agent is chosen.
            await planKeptIdea(opts.consumerRoot).catch((e: unknown) => process.stderr.write(`${JSON.stringify({ event: "product.idea_unplanned", detail: (e as Error).message.slice(0, 300) })}\n`));
            return { ...done, ...(done.committed ? { published: await (direct ? publishDirect : publishPolicy)(opts.consumerRoot, "set up terafactory", who) } : {}), next: "/connections?setup=1" };
          })();
        sendJson(res, 202, { ok: true, outcome: "set_up", units: [], ...done });
        // The full floor takes over once this answer has left.
        res.once("finish", () => setup.onDone());
        return;
      } catch (e) {
        if (e instanceof SetupError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    return sendError(res, 404, "floor.not_found", "this repository is not set up yet; set it up first");
  }

  function stepUpRefusal(req: IncomingMessage, res: ServerResponse): void {
    sendError(res, 403, "floor.step_up_required", `this action needs you to have signed in within the last ${windowWords(opts.auth.stepUpMinutes(req))}: sign in again at /auth/login?step_up=1, and you will come back to where you were`);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req, opts.allowedHosts) || !originAllowed(req)) {
      return sendError(res, 403, "floor.forbidden_origin", "request host or origin is not this floor");
    }
    const url = new URL(req.url ?? "/", "http://floor.local");
    // Liveness for the container and the proxy: no sign-in, and nothing about the factory.
    if (req.method === "GET" && url.pathname === "/healthz") return sendJson(res, 200, { ok: true });
    if (await opts.auth.handle(req, res, url)) return;
    if (req.method === "GET" && serveAsset(res, url.pathname, opts.clientDir, req)) return;
    // A GitHub session's organizations and teams are read again when due, so someone removed loses access.
    await opts.auth.revalidate(req);
    const identity = opts.auth.identify(req, options.project);
    if (req.method === "GET" && isAppRoute(url.pathname)) {
      if (!identity) {
        res.writeHead(302, { location: "/auth/login", "cache-control": "no-store" });
        res.end();
        return;
      }
      return servePage(res, opts.clientDir);
    }
    if (url.pathname.startsWith("/api/") && !identity) {
      return sendError(res, 401, "floor.unauthenticated", "sign in at /auth/login");
    }
    // A guarded action by someone whose last sign-in is older than the step-up window asks them to sign in again (ADR-089).
    if (identity && req.method === "POST" && STEP_UP_ACTIONS.test(url.pathname) && !opts.auth.recentlyAuthenticated(req)) return stepUpRefusal(req, res);
    // The person's own sessions, and ending one (ADR-089): anyone signed in, for themselves only.
    if (url.pathname === "/api/sessions" && identity) {
      if (req.method === "GET") return sendJson(res, 200, { sessions: await opts.auth.listSessions(req), step_up_minutes: opts.auth.stepUpMinutes(req) });
      return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
    }
    if (url.pathname === "/api/sessions/revoke" && identity) {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      const ref = typeof body?.ref === "string" ? body.ref : "";
      if (!ref) return sendError(res, 400, "floor.bad_request", "ending a session takes ref, the session's name from the list");
      return (await opts.auth.revokeSession(req, ref)) ? sendJson(res, 200, { ok: true }) : sendError(res, 404, "floor.not_found", "you have no such session");
    }
    // A repository not set up yet answers only who is signed in and its setup.
    if (opts.setup && identity) return routeSetup(req, res, url, identity, opts.setup);
    if (req.method === "GET" && url.pathname === "/api/me" && identity) {
      // What the page may offer; the action routes still authorize every call on their own.
      // "May do this to your own work": a grant that needs a relationship counts, and each call is checked against the unit.
      const can = (cap: "stop_own_unit" | "stop_factory" | "typed_recovery" | "enter_work"): boolean => opts.controls !== undefined && anyRoleGrants(cap, identity.roles, { own: true, assigned: true });
      const actions = {
        stop_unit: can("stop_own_unit"), stop_line: can("stop_factory"), recover: can("typed_recovery"), add_work: can("enter_work"),
        // Export needs no controls: it reads, and records who exported what.
        export: anyRoleGrants("evidence_export", identity.roles, { own: true, assigned: true, revision: true, runSettled: true }),
        connect: opts.connections !== undefined && anyRoleGrants("configure_connections", identity.roles, {}),
        configure: opts.settings !== undefined && anyRoleGrants("configure_policy", identity.roles, {}),
        // ADR-078's own capabilities: sending backlog tickets, approving their criteria, and who signs in.
        send_backlog: opts.controls !== undefined && anyRoleGrants("target_backlog", identity.roles, {}),
        approve_criteria: opts.controls !== undefined && anyRoleGrants("approve_criteria", identity.roles, {}),
        raise_limit: opts.settings !== undefined && anyRoleGrants("raise_limit", identity.roles, {}),
        manage_people: opts.settings?.people !== undefined && anyRoleGrants("manage_people", identity.roles, {}),
        grant_exception: opts.controls?.grantException !== undefined && anyRoleGrants("grant_exception", identity.roles, {}),
        // The sign-off roles this person may sign as; each call is checked against the control's role again.
        sign_as: opts.controls?.signControl !== undefined && anyRoleGrants("sign_control", identity.roles, {}) ? [...(identity.signs_for ?? [])] : [],
      };
      // A view, not an action: whether the sidebar offers the team view; its route authorizes again.
      // The views a person's roles open, so navigation offers nothing else; each route authorizes again.
      const views = {
        team: teamVisible(identity.roles),
        floor: anyRoleGrants("all_active_units", identity.roles, { aggregate: true }) || anyRoleGrants("own_ticket_status", identity.roles, { own: true, assigned: true }),
        git: anyRoleGrants("diff_and_files", identity.roles, { runSettled: true }),
        agents: anyRoleGrants("routing_telemetry", identity.roles, {}),
        history: anyRoleGrants("signed_history", identity.roles, { own: true, summary: true, runSettled: true }),
        ...(await extensions.views({ roles: identity.roles, consumerRoot: opts.consumerRoot })),
      };
      // The units held for this person's signature, so the sidebar can lead them there.
      const awaiting = [...(await signableUnits(identity, opts.controls))].sort();
      const signed = [...(await signedUnits(identity, opts.controls))].filter((id) => !awaiting.includes(id)).sort();
      return sendJson(res, 200, {
        id: identity.id, ...(identity.display_name ? { display_name: identity.display_name } : {}), roles: identity.roles, provider: identity.provider,
        step_up_minutes: opts.auth.stepUpMinutes(req),
        ...(identity.provider === "local" ? bannerFor(identity, actions.configure, opts.auth.setupCodeRequired) : {}),
        actions, views, ...(awaiting.length > 0 ? { awaiting_signature: awaiting } : {}), ...(signed.length > 0 ? { signed } : {}), ...(opts.controls ? { work_entry: opts.controls.tracker.kind === "kanban" ? "kanban" : "tracker" } : {}),
        ...(opts.controls?.proofCheck ? { proof_check: await opts.controls.proofCheck() } : {}),
      });
    }
    // A person's own notification preference: anyone signed in, for themselves only.
    if (url.pathname === "/api/me/notifications" && identity) {
      if (req.method === "GET") {
        const pref = readPrefs(opts.consumerRoot)[identity.id];
        return sendJson(res, 200, { allowed: defaultEvents(identity.roles), ...(pref ? { preference: { via: pref.via, address: pref.address, events: pref.events } } : {}) });
      }
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      try {
        const saved = savePreference(opts.consumerRoot, { id: identity.id, roles: identity.roles, ...(identity.aliases ? { aliases: identity.aliases } : {}) }, { via: body.via, address: body.address, events: body.events });
        return sendJson(res, 202, { ok: true, outcome: "preference_saved", units: [], preference: { via: saved.via, address: saved.address, events: saved.events } });
      } catch (e) {
        if (e instanceof NotifyPreferenceError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    const who = identity as Identity;
    // One fold per request; every authorization below reads its recorded facts (settled runs, relationships), and only authorized parts leave.
    let folded: FactoryState | undefined;
    const full = (): FactoryState => (folded ??= fold(loadEvents(opts.consumerRoot), { now: opts.now(), wipLimits: opts.wipLimits }));
    // The plan being written, if any: one is written at a time, and the board shows it in place of the last answer.
    const planBeingWritten = () => planInProgress(loadEvents(opts.consumerRoot), queuedWork(opts.consumerRoot), (u) => full().units[u]?.state);
    const refuseWhilePlanning = (unit: string): void => sendJson(res, 409, { ok: false, failure_mode: "control.plan_in_progress", trace_id: newTraceId(), detail: `${unit} is being planned now: its answer shows here when it is ready`, recovery_actions: [] });
    const subjectOf = (id: string): Subject => subjectFor(who, full(), id);
    // The units waiting on this person's signature: visible and signable one by one, never their whole run.
    // And the units they signed, still readable after the sign-off.
    const signable = identity ? new Set([...(await signableUnits(identity, opts.controls)), ...(await signedUnits(identity, opts.controls))]) : new Set<string>();
    const unitSubject = (unitId: string, runId: string): Subject => (signable.has(unitId) ? { ...subjectOf(runId), signer: true } : subjectOf(runId));
    const unitVisible = (unitId: string, runId: string): boolean => runVisible(who.roles, unitSubject(unitId, runId));
    // Held units waiting only for a signature show as awaiting approval; asked only when one is held not certified.
    const approvals = opts.controls?.awaitingApproval && Object.values(full().units).some((u) => u.state === "halted" && u.halt?.halt_code === "not_certified") ? await opts.controls.awaitingApproval() : new Map<string, AwaitingApproval>();
    const floorView = (): FactoryState | undefined => {
      folded = undefined;
      const s = full();
      const anyVisible = signable.size > 0 || Object.keys(s.runs).some((id) => runVisible(who.roles, subjectOf(id)));
      if (!floorVisible(who.roles, anyVisible)) return undefined;
      return floorViewFor(s, who.roles, subjectOf, signable, approvals);
    };
    const floorDenied = (): void => sendError(res, 403, "authz.denied", `no role of ${who.id} sees any run or the floor's aggregates (${who.roles.join(", ") || "no roles"})`);
    // The server's own health, for anyone signed in: versions and readiness, never a credential.
    if (req.method === "GET" && url.pathname === "/api/health") return sendJson(res, 200, serverHealth(opts.consumerRoot, opts.now(), opts.healthProbes));
    if (req.method === "GET" && url.pathname === "/api/shell") {
      // A change held only for a signature waits for approval; it is not a stop.
      const stops = Object.entries(full().units).filter(([id, u]) => u.state === "halted" && !approvals.get(id)?.only_sign_offs).length;
      if (!floorView()) return floorDenied();
      // Whether the rules certification reads are the ones set here; the remote is re-read in the background.
      refreshPolicy();
      return sendJson(res, 200, { ...(await shellView(opts.consumerRoot, opts.context, opts.projects.length > 0, stops)), policy: policyStatus(opts.consumerRoot) });
    }
    if (req.method === "GET" && (url.pathname === "/api/git" || url.pathname.startsWith("/api/git/commits/"))) {
      if (!floorView()) return floorDenied();
      const gitOpts = { consumerRoot: opts.consumerRoot, defaultBranch: defaultBranchOf(opts.consumerRoot, opts.context), state: full(), roles: who.roles, subjectOf };
      if (url.pathname === "/api/git") return sendJson(res, 200, buildGitView(gitOpts));
      const found = commitDetail(gitOpts, decodeURIComponent(url.pathname.slice("/api/git/commits/".length)));
      if (found.kind === "missing") return sendError(res, 404, "floor.not_found", `no commit ${url.pathname.slice("/api/git/commits/".length)} in this repository`);
      if (found.kind === "denied") return sendError(res, 403, "authz.denied", `no role of ${who.id} may see this commit's unit or repository content (${who.roles.join(", ") || "no roles"})`, found.runId ?? undefined);
      return sendJson(res, 200, found.detail);
    }
    // The code at a branch or commit, read from git's objects, and the download that takes it away (ADR-114).
    if (req.method === "GET" && (url.pathname === "/api/git/tree" || url.pathname === "/api/git/file" || url.pathname === "/api/git/archive")) {
      if (!floorView()) return floorDenied();
      const gitOpts = { consumerRoot: opts.consumerRoot, defaultBranch: defaultBranchOf(opts.consumerRoot, opts.context), state: full(), roles: who.roles, subjectOf };
      const ref = url.searchParams.get("ref") ?? gitOpts.defaultBranch;
      const denied = (runId: string | null) => sendError(res, 403, "authz.denied", `no role of ${who.id} may read the code at ${ref} (${who.roles.join(", ") || "no roles"})`, runId ?? undefined);
      if (url.pathname !== "/api/git/archive") {
        const path = url.searchParams.get("path") ?? "";
        const found = url.pathname === "/api/git/tree" ? codeTree(gitOpts, ref, path) : codeFile(gitOpts, ref, path);
        if (found.kind === "missing") return sendError(res, 404, "floor.not_found", `no ${url.pathname === "/api/git/tree" ? "directory" : "file"} ${path || "/"} at ${ref}`);
        if (found.kind === "denied") return denied(found.runId);
        return sendJson(res, 200, found.value);
      }
      const format = url.searchParams.get("format") ?? "zip";
      if (format !== "zip" && format !== "bundle") return sendError(res, 400, "floor.bad_request", "format is zip or bundle");
      // A bundle carries the default branch's whole history, so it is of the default branch only.
      const at = resolveCodeRef(gitOpts, format === "bundle" ? gitOpts.defaultBranch : ref);
      if (at.kind === "missing") return sendError(res, 404, "floor.not_found", `no branch or commit ${ref} in this repository`);
      if (at.kind === "denied") return denied(at.runId);
      const name = basename(opts.consumerRoot).replace(/[^A-Za-z0-9._-]/g, "-") || "code";
      const archive = codeArchive(format, name, at.sha, gitOpts.defaultBranch);
      recordCodeDownload(opts.consumerRoot, who, { view: url.pathname, target: `${format}:${at.ref}@${at.sha.slice(0, 12)}`, traceId: newTraceId() }, opts.now());
      streamGit(req, res, archive.args, opts.consumerRoot, { "content-type": archive.contentType, "content-disposition": `attachment; filename="${archive.fileName}"`, "cache-control": "no-store", "x-terafactory-commit": at.sha });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/search") {
      const view = floorView() ?? null;
      const q = url.searchParams.get("q") ?? "";
      const git = view && q.trim() !== "" ? buildGitView({ consumerRoot: opts.consumerRoot, defaultBranch: defaultBranchOf(opts.consumerRoot, opts.context), state: full(), roles: who.roles, subjectOf }) : null;
      const history = q.trim() !== "" ? buildHistory({ consumerRoot: opts.consumerRoot, events: loadEvents(opts.consumerRoot), state: full(), roles: who.roles, subjectOf, now: opts.now() }) : { records: [], verified: 0, broken: [] };
      return sendJson(res, 200, search(q, { floor: view, git, history }));
    }
    if (req.method === "GET" && url.pathname === "/api/views/qa") {
      if (!floorView()) return floorDenied();
      return sendJson(res, 200, qaView(opts.consumerRoot, full(), who.roles, subjectOf, (runId, unitId) =>
        recordSensitiveRead(opts.consumerRoot, who, { runId, unitId, view: url.pathname, fieldClass: "evidence_full", target: `unit:${unitId}` })));
    }
    if (req.method === "GET" && url.pathname === "/api/views/agents") {
      if (!floorView()) return floorDenied();
      const routing = await opts.context?.routing?.();
      return sendJson(res, 200, buildAgentsView({
        consumerRoot: opts.consumerRoot, events: loadEvents(opts.consumerRoot), roles: who.roles, subjectOf, now: opts.now(),
        windowDays: routing?.policy.window_days ?? DEFAULT_TELEMETRY_WINDOW_DAYS, auto: routing?.auto ?? false, ...(routing ? { policy: routing.policy } : {}),
      }));
    }
    if (req.method === "GET" && url.pathname === "/api/views/auditor") {
      const events = loadEvents(opts.consumerRoot);
      const history = buildHistory({ consumerRoot: opts.consumerRoot, events, state: full(), roles: who.roles, subjectOf, now: opts.now() });
      return sendJson(res, 200, auditorView(opts.consumerRoot, full(), events, history, who.roles, subjectOf));
    }
    if (req.method === "GET" && url.pathname === "/api/views/team") {
      if (!teamVisible(who.roles)) return sendError(res, 403, "authz.denied", `no role of ${who.id} reads the team view (${who.roles.join(", ") || "no roles"})`);
      const days = url.searchParams.get("days");
      if (days !== null && !TEAM_WINDOWS.has(days)) return sendError(res, 400, "floor.bad_request", `days is one of ${[...TEAM_WINDOWS].join(", ")}`);
      return sendJson(res, 200, buildTeamView({ state: full(), events: loadEvents(opts.consumerRoot), members: opts.auth.members(req), findings: integrityFindings(opts.consumerRoot), now: opts.now(), ...(days !== null ? { days: Number(days) } : {}) }));
    }
    // The legacy extension's pages and actions (ADR-121): none registered, none answered, and the request falls through to the 404.
    if (await extensions.route({ req, res, url, who, consumerRoot: opts.consumerRoot, config: () => loadConfig(opts.consumerRoot, terafactoryRoot()), traceId: newTraceId(), controls: opts.controls, settings: opts.settings, now: opts.now })) return;
    if (req.method === "GET" && url.pathname === "/api/portfolio") {
      const view = portfolioView(opts.consumerRoot, opts.projects, who, opts.now());
      return view ? sendJson(res, 200, view) : sendError(res, 403, "authz.denied", `no role of ${who.id} reads aggregate numbers (${who.roles.join(", ") || "no roles"})`);
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      return sendJson(res, 200, buildHistory({ consumerRoot: opts.consumerRoot, events: loadEvents(opts.consumerRoot), state: full(), roles: who.roles, subjectOf, now: opts.now() }));
    }
    const tamperMatch = /^\/api\/records\/([^/]+)\/tamper-check$/.exec(url.pathname);
    if (req.method === "GET" && tamperMatch) {
      const id = decodeURIComponent(tamperMatch[1]!);
      const verify = opts.context?.verifyCertificate;
      if (!verify) return sendError(res, 409, "floor.tamper_unavailable", "this floor cannot verify certificates");
      const found = await recordTamperCheck({ consumerRoot: opts.consumerRoot, events: loadEvents(opts.consumerRoot), state: full(), now: opts.now(), roles: who.roles, subjectOf }, id, verify);
      // A record this viewer cannot read is refused the same way the record page refuses it.
      if (found.kind === "missing") return sendError(res, 403, "authz.denied", `record ${id}: no role of ${who.id} may read it (${who.roles.join(", ") || "no roles"})`);
      if (found.kind === "unavailable") return sendError(res, 409, "floor.tamper_unavailable", found.reason);
      return sendJson(res, 200, found.check);
    }
    const recordMatch = /^\/api\/records\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && recordMatch) {
      const id = decodeURIComponent(recordMatch[1]!);
      const events = loadEvents(opts.consumerRoot);
      const base = { consumerRoot: opts.consumerRoot, events, state: full(), now: opts.now() };
      const found = await recordDetail({ ...base, roles: who.roles, subjectOf }, id, opts.context?.verifyCertificate);
      if (found.kind === "missing") {
        // Say whether it exists at all without saying anything about it.
        const exists = buildHistory({ ...base, roles: ["auditor", "engineering_lead"], subjectOf: (r) => ({ ...subjectOf(r), runSettled: true }) }).records.some((r) => r.record_id === id);
        return exists ? sendError(res, 403, "authz.denied", `record ${id}: no role of ${who.id} may read it (${who.roles.join(", ") || "no roles"})`) : sendError(res, 404, "floor.not_found", `no record ${id}`);
      }
      if (found.evidenceSent) recordSensitiveRead(opts.consumerRoot, who, { runId: found.detail.record.run_id, unitId: found.detail.record.unit_id, view: url.pathname, fieldClass: "evidence_full", target: `record:${id}` });
      return sendJson(res, 200, found.detail);
    }
    if (req.method === "GET" && url.pathname === "/api/policy") {
      const view = await policyView(full(), who, subjectOf, opts.context, (runId) =>
        recordSensitiveRead(opts.consumerRoot, who, { runId, view: url.pathname, fieldClass: "policy", target: "policy" }));
      return view ? sendJson(res, 200, view) : sendError(res, 403, "authz.denied", `no role of ${who.id} may read the policy of any run it sees (${who.roles.join(", ") || "no roles"})`);
    }
    // A floor view carrying live activity lines is a transcript read: recorded per run, before it is sent (design.md §13.4).
    const auditActivity = (view: FactoryState, audited: Set<string>): void => {
      for (const [unitId, u] of Object.entries(view.units)) {
        if (!u.activity || audited.has(u.run_id)) continue;
        recordSensitiveRead(opts.consumerRoot, who, { runId: u.run_id, unitId, view: "/api/floor", fieldClass: "transcript", target: `unit:${unitId}` });
        audited.add(u.run_id);
      }
    };
    if (req.method === "GET" && url.pathname === "/api/floor") {
      const view = floorView();
      if (view) auditActivity(view, new Set());
      return view ? sendJson(res, 200, view) : floorDenied();
    }
    if (req.method === "GET" && url.pathname === "/api/floor/stream") {
      const first = floorView();
      if (!first) return floorDenied();
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
      // Once per run per connection, like the run stream's audited reads.
      const auditedRuns = new Set<string>();
      const push = (view: FactoryState): void => {
        auditActivity(view, auditedRuns);
        res.write(`id: ${view.projection.last_event_id ?? ""}\nevent: floor\ndata: ${JSON.stringify(view)}\n\n`);
      };
      push(first);
      let sig = events.signature();
      let sentAt = Date.now();
      const poll = setInterval(() => void events.refresh().then(() => {
        const now = events.signature();
        if (now === sig && Date.now() - sentAt < opts.refreshMs) return;
        sig = now;
        sentAt = Date.now();
        const view = floorView();
        if (view) push(view);
      }, () => undefined), opts.pollMs);
      const beat = setInterval(() => res.write(": keep-alive\n\n"), opts.heartbeatMs);
      const stop = (): void => {
        clearInterval(poll);
        clearInterval(beat);
      };
      req.on("close", stop);
      res.on("close", stop);
      return;
    }
    if (url.pathname === "/api/actions/export") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const runId = typeof body.run_id === "string" ? body.run_id : "";
      const audience = String(body.audience ?? "");
      if (runId === "" || !PERSONAS.includes(audience as Persona)) return sendError(res, 400, "floor.bad_request", `export needs run_id and an audience: ${PERSONAS.join(", ")}`);
      const unitId = typeof body.unit_id === "string" ? body.unit_id : undefined;
      try {
        const subject = subjectOf(runId);
        authorizeAction("evidence_export", who.roles, subject);
        const out = buildExport({ consumerRoot: opts.consumerRoot, runId, ...(unitId ? { unitId } : {}), audience: audience as Persona, exporter: who, exporterSubject: subject, state: full(), events: loadEvents(opts.consumerRoot), now: opts.now(), exportId: `export-${newTraceId()}`, packs: await packsOn(opts.consumerRoot) });
        // Evidence ids leave the server in the file: a sensitive read, recorded before it is sent.
        if (out.sidecar.evidence_digests.length > 0) recordSensitiveRead(opts.consumerRoot, who, { runId, unitId: unitId ?? null, view: url.pathname, fieldClass: "evidence_full", target: `export:${out.sidecar.export_id}` });
        recordOperatorAction(opts.consumerRoot, who, { runId, unitId: unitId ?? null, action: "export", target: `${audience}:${out.sidecar.export_id}`, outcome: out.sidecar.redaction_applied ? "exported with redaction" : "exported" });
        return sendJson(res, 200, { file_name: out.fileName, html: out.html, sidecar: out.sidecar });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message, runId);
        if (e instanceof ExportError) return sendError(res, e.failure_mode === "export.invalid" ? 500 : 404, e.failure_mode === "export.invalid" ? "floor.internal_error" : "floor.not_found", e.message, runId);
        throw e;
      }
    }
    if (url.pathname === "/api/connections" || /^\/api\/actions\/(connect|connect-test|connect-discover|signing|connect-forget-github-token|connect-skip-tracker|agent-credential|agent-credential-forget)$/.test(url.pathname)) {
      if (!opts.connections) return sendError(res, 404, "floor.not_found", "this floor was started without its Connections page");
      if (!anyRoleGrants("configure_connections", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change connections (configure_connections)`);
      const connections = opts.connections;
      try {
        if (req.method === "GET" && url.pathname === "/api/connections") return sendJson(res, 200, await connections.describe());
        if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        const body = await readJson(req);
        if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
        // Setup's tracker step passed on purpose, recorded so the project says so instead of waiting for tickets.
        if (url.pathname.endsWith("/connect-skip-tracker")) {
          recordOperatorAction(opts.consumerRoot, who, { runId: projectRun(opts.consumerRoot, "setup"), action: "skip_tracker", target: "tracker", outcome: "no tracker for now" });
          return sendJson(res, 202, { ok: true, outcome: "tracker_skipped", units: [] });
        }
        if (url.pathname.endsWith("/connect-forget-github-token")) {
          if (!connections.forgetGithubToken) return sendError(res, 404, "floor.not_found", "this floor cannot remove a saved token");
          const r = await connections.forgetGithubToken();
          return sendJson(res, 202, { ok: true, outcome: r.removed ? "token_removed" : "no_saved_token", units: [] });
        }
        if (url.pathname.endsWith("/agent-credential") || url.pathname.endsWith("/agent-credential-forget")) {
          if (!connections.agentCredentials) return sendError(res, 404, "floor.not_found", "this floor cannot keep agent credentials");
          if (!anyRoleGrants("manage_credentials", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the agents' credentials (manage_credentials)`);
          const agent = String(body.agent ?? "");
          if (url.pathname.endsWith("/agent-credential-forget")) {
            return sendJson(res, 202, { ok: true, outcome: connections.agentCredentials.forget(agent) ? "credential_removed" : "no_saved_credential", units: [] });
          }
          if (!body.values || typeof body.values !== "object") return sendError(res, 400, "floor.bad_request", "agent-credential takes agent, kind and values");
          const probe = await connections.agentCredentials.save({ agent, kind: String(body.kind ?? ""), values: body.values as Record<string, unknown>, monthly_limit_usd: body.monthly_limit_usd }, { id: who.id });
          return sendJson(res, 202, { ok: true, outcome: "credential_saved", units: [], detail: probe.detail, ...(probe.provider_usage ? { provider_usage: probe.provider_usage } : {}) });
        }
        if (url.pathname.endsWith("/signing")) {
          const r = await connections.initSigning({ id: who.id, roles: who.roles });
          return sendJson(res, 202, { ok: true, outcome: "signing_on", units: [], key_id: r.keyId, committed: r.committed, ...(r.published ? { published: r.published } : {}) });
        }
        const input: ConnectionInput = {
          category: body.category as ConnectionInput["category"], impl: String(body.impl ?? ""),
          ...(body.settings && typeof body.settings === "object" ? { settings: body.settings as Record<string, unknown> } : {}),
          ...(body.env && typeof body.env === "object" ? { env: body.env as Record<string, string> } : {}),
        };
        if (url.pathname.endsWith("/connect-test")) return sendJson(res, 200, await connections.test(input));
        if (url.pathname.endsWith("/connect-discover")) {
          if (!connections.discover) return sendError(res, 404, "floor.not_found", "this floor cannot look a tracker up");
          return sendJson(res, 200, await connections.discover(input));
        }
        const saved = await connections.save(input, { id: who.id, roles: who.roles });
        opts.controls = (await connections.reloadControls()) ?? opts.controls;
        opts.context = await connections.reloadContext();
        return sendJson(res, 202, { ok: true, outcome: "saved", units: [], ...saved });
      } catch (e) {
        if (e instanceof ConnectionError) return sendJson(res, e.failure_mode === "connections.invalid" ? 400 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof AgentCredentialError || e instanceof CredentialStoreError) return sendJson(res, e.failure_mode === "credentials.invalid" ? 400 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof SigningSetupError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // The agent drafts the checks for the person to approve on Settings: read-only, for configure_policy only.
    if (url.pathname === "/api/actions/draft-checks") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings) return sendError(res, 404, "floor.not_found", "this floor was started without its Settings page");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      if (!(await readJson(req))) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      if (!opts.settings.draftChecks) return sendJson(res, 200, { ok: false, detail: "this floor cannot draft checks; add them by hand" });
      return sendJson(res, 200, await opts.settings.draftChecks());
    }
    // The agent drafts the codebase narrative for the person to approve on Settings: read-only, for configure_policy only.
    if (url.pathname === "/api/actions/draft-narrative") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings) return sendError(res, 404, "floor.not_found", "this floor was started without its Settings page");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      if (!(await readJson(req))) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      if (!opts.settings.draftNarrative) return sendJson(res, 200, { ok: false, detail: "this floor cannot draft the narrative; write it in AGENTS.md by hand" });
      return sendJson(res, 200, await opts.settings.draftNarrative());
    }
    // The person approves the narrative, corrected or not; it is written into AGENTS.md and committed naming them.
    if (url.pathname === "/api/actions/approve-narrative") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings?.approveNarrative) return sendError(res, 404, "floor.not_found", "this floor cannot approve a narrative");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      if (typeof body.narrative !== "string" || body.narrative.trim() === "") return sendError(res, 400, "floor.bad_request", "approve-narrative takes narrative, the text to keep");
      try {
        return sendJson(res, 200, { ok: true, ...(await opts.settings.approveNarrative(body.narrative, { id: who.id, roles: who.roles })) });
      } catch (e) {
        if (e instanceof SettingsError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // The project's bootstrap (BOOT.3, BOOT.4): read it, run it, and act on a finding; every one is configure_policy.
    if (url.pathname === "/api/bootstrap" || url.pathname === "/api/bootstrap/stream" || /^\/api\/actions\/bootstrap-(run|raise|apply|dismiss)$/.test(url.pathname)) {
      if (!opts.settings?.bootstrap) return sendError(res, 404, "floor.not_found", "this floor cannot show the project's bootstrap");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      const boot = opts.settings.bootstrap;
      if (url.pathname === "/api/bootstrap") {
        if (req.method !== "GET") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        return sendJson(res, 200, await boot.describe());
      }
      // The bootstrap as it happens (BOOT.7): the whole view again whenever its log, its findings or the recipe change.
      if (url.pathname === "/api/bootstrap/stream") {
        if (req.method !== "GET") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
        let sig = boot.signature();
        let closed = false;
        const push = async (): Promise<void> => {
          const view = await boot.describe();
          if (!closed) res.write(`event: bootstrap\ndata: ${JSON.stringify(view)}\n\n`);
        };
        await push();
        const poll = setInterval(() => {
          const now = boot.signature();
          if (now === sig) return;
          sig = now;
          void push().catch(() => res.write(": the view could not be read\n\n"));
        }, opts.pollMs);
        const beat = setInterval(() => res.write(": keep-alive\n\n"), opts.heartbeatMs);
        const stop = (): void => {
          closed = true;
          clearInterval(poll);
          clearInterval(beat);
        };
        req.on("close", stop);
        res.on("close", stop);
        return;
      }
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const actor = { id: who.id, roles: who.roles };
      const fail = (detail: string | undefined): void => sendJson(res, 409, { ok: false, failure_mode: "bootstrap.refused", trace_id: newTraceId(), detail: detail ?? "refused", recovery_actions: [] });
      try {
        if (url.pathname.endsWith("bootstrap-run")) {
          const r = await boot.start(body["write"] === true, actor);
          return sendJson(res, r.started ? 202 : 409, r.started ? { ok: true } : { ok: false, failure_mode: "bootstrap.refused", trace_id: newTraceId(), detail: r.detail ?? "refused", recovery_actions: [] });
        }
        if (typeof body["id"] !== "string") return sendError(res, 400, "floor.bad_request", "the action takes id, the finding's id");
        if (url.pathname.endsWith("bootstrap-raise")) {
          const r = await boot.raise(body["id"], actor);
          return r.ok ? sendJson(res, 200, { ok: true, ticket: r.ticket, ...(r.note ? { note: r.note } : {}) }) : fail(r.detail);
        }
        if (url.pathname.endsWith("bootstrap-apply")) {
          const r = await boot.apply(body["id"], actor);
          return r.ok ? sendJson(res, 200, { ok: true, committed: r.committed }) : fail(r.detail);
        }
        const r = await boot.dismiss(body["id"], typeof body["reason"] === "string" ? body["reason"] : "", actor);
        return r.ok ? sendJson(res, 200, { ok: true }) : fail(r.detail);
      } catch (e) {
        if (e instanceof SettingsError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // A regulatory pack's setup (ADR-099): read and act on it, for configure_policy only; each write names the person.
    if (url.pathname.startsWith("/api/compliance/") || url.pathname === "/api/actions/compliance") {
      const compliance = opts.settings?.compliance;
      if (!compliance) return sendError(res, 404, "floor.not_found", "this floor cannot set up a compliance pack");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not set up a compliance pack (configure_policy)`);
      const fail = (e: SettingsError): void => sendJson(res, e.failure_mode === "settings.write_failed" ? 409 : 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
      try {
        if (req.method === "GET") {
          const pack = url.pathname.slice("/api/compliance/".length);
          if (!PACK_ID.test(pack)) return sendError(res, 404, "floor.not_found", `no pack ${pack}`);
          return sendJson(res, 200, await compliance.describe(pack));
        }
        if (req.method !== "POST" || url.pathname !== "/api/actions/compliance") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        const body = await readJson(req);
        if (!body || typeof body.pack !== "string" || !PACK_ID.test(body.pack) || typeof body.action !== "string") return sendError(res, 400, "floor.bad_request", "a compliance action takes pack and action");
        const actor = { id: who.id, roles: who.roles };
        const pack = body.pack;
        const str = (k: string): string => {
          if (typeof body[k] !== "string") throw new SettingsError(`${body.action} takes ${k}`, "settings.invalid");
          return body[k] as string;
        };
        switch (body.action) {
          case "start": await compliance.start(pack, actor); break;
          case "save": {
            if (!body.settings || typeof body.settings !== "object" || Array.isArray(body.settings)) throw new SettingsError("save takes settings, an object", "settings.invalid");
            await compliance.save(pack, body.settings as Record<string, unknown>, actor);
            break;
          }
          case "draft": return sendJson(res, 200, { ok: true, ...(await compliance.draft(pack, actor)) });
          case "edit": return sendJson(res, 200, { ok: true, version: await compliance.edit(pack, str("document"), str("text"), actor) });
          case "confirm": {
            if (!Number.isInteger(body.version)) throw new SettingsError("confirm takes version, a whole number", "settings.invalid");
            await compliance.confirm(pack, str("document"), body.version as number, actor);
            break;
          }
          case "answer": {
            if (!Number.isInteger(body.version) || !Array.isArray(body.answers) || !body.answers.every((a: unknown) => typeof a === "string")) throw new SettingsError("answer takes version and answers, a list of texts", "settings.invalid");
            return sendJson(res, 200, { ok: true, version: await compliance.answer(pack, str("document"), body.version as number, body.answers as string[], actor) });
          }
          case "turn-on": await compliance.turnOn(pack, actor); break;
          case "off": await compliance.off(pack, actor); break;
          case "raise": return sendJson(res, 200, await compliance.raise(pack, str("need"), actor));
          default: return sendError(res, 400, "floor.bad_request", `no compliance action ${String(body.action)}`);
        }
        if (opts.connections) opts.controls = (await opts.connections.reloadControls()) ?? opts.controls;
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        if (e instanceof SettingsError) return fail(e);
        throw e;
      }
    }
    // One agent checked again after the person installed or signed it in: configure_policy only, since it runs the agent's CLI.
    if (url.pathname === "/api/settings/agent") {
      if (req.method !== "GET") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings?.agent) return sendError(res, 404, "floor.not_found", "this floor cannot check an agent again");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      try {
        return sendJson(res, 200, await opts.settings.agent(url.searchParams.get("name") ?? ""));
      } catch (e) {
        if (e instanceof SettingsError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // The agent set up in one step: the key saved (manage_credentials), then the agent chosen on its model (configure_policy).
    if (url.pathname === "/api/agent-setup" || url.pathname === "/api/actions/agent-setup") {
      if (!opts.settings) return sendError(res, 404, "floor.not_found", "this floor was started without its Settings page");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not choose the agent (configure_policy)`);
      if (req.method === "GET" && url.pathname === "/api/agent-setup") return sendJson(res, 200, describeAgentSetup(await opts.settings.describe(), opts.connections?.agentCredentials ? describeAgentCredentials(opts.consumerRoot, new Date()) : null, anyRoleGrants("manage_credentials", who.roles, {})));
      if (req.method !== "POST" || url.pathname !== "/api/actions/agent-setup") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      if (!body || typeof body.agent !== "string") return sendError(res, 400, "floor.bad_request", "agent-setup takes agent, and kind and values when a key is saved");
      const key = body.values && typeof body.values === "object" ? { kind: String(body.kind ?? ""), values: body.values as Record<string, unknown> } : undefined;
      if (key && !anyRoleGrants("manage_credentials", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the agents' credentials (manage_credentials)`);
      const saveKey = opts.connections?.agentCredentials?.save;
      try {
        const done = await setUpAgent({ agent: body.agent, ...(key ? { key } : {}) }, { id: who.id, roles: who.roles }, { describe: opts.settings.describe, save: opts.settings.save, ...(opts.settings.models ? { models: opts.settings.models } : {}), ...(saveKey ? { saveKey } : {}) });
        if (opts.connections) {
          opts.controls = (await opts.connections.reloadControls()) ?? opts.controls;
          opts.context = await opts.connections.reloadContext();
        }
        return sendJson(res, 202, { ok: true, outcome: "agent_set_up", units: [], ...done });
      } catch (e) {
        if (e instanceof AgentCredentialError || e instanceof CredentialStoreError) return sendJson(res, e.failure_mode === "credentials.invalid" ? 400 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof SettingsError) return sendJson(res, e.failure_mode === "settings.write_failed" ? 409 : 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // The models each agent offers, for Settings' choices: configure_policy only, since reading them starts the agent.
    if (url.pathname === "/api/settings/models") {
      if (req.method !== "GET") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings?.models) return sendError(res, 404, "floor.not_found", "this floor cannot read the agents' models");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      return sendJson(res, 200, await opts.settings.models(url.searchParams.get("refresh") === "1"));
    }
    // The Settings page: read and save, for configure_policy only, every save a commit naming who made it.
    // People and their roles: configure_policy, checked here before anything is read or written.
    if (url.pathname === "/api/settings/secrets" || url.pathname === "/api/actions/secret") {
      if (!opts.settings?.secrets) return sendError(res, 404, "floor.not_found", "this floor keeps no project secrets");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the project's secrets (configure_policy)`);
      try {
        if (req.method === "GET" && url.pathname === "/api/settings/secrets") return sendJson(res, 200, await opts.settings.secrets.describe());
        if (req.method !== "POST" || url.pathname !== "/api/actions/secret") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        const body = await readJson(req);
        if (!body || typeof body.name !== "string") return sendError(res, 400, "floor.bad_request", "a secret action takes name, and value or remove: true");
        if (body.remove === true) return sendJson(res, 202, { ok: true, outcome: (await opts.settings.secrets.remove(body.name, { id: who.id })) ? "secret_removed" : "no_such_secret", units: [] });
        if (typeof body.value !== "string") return sendError(res, 400, "floor.bad_request", "a secret action takes name, and value or remove: true");
        await opts.settings.secrets.set(body.name, body.value, { id: who.id });
        return sendJson(res, 202, { ok: true, outcome: "secret_set", units: [] });
      } catch (e) {
        if (e instanceof ProjectSecretError || e instanceof CredentialStoreError) return sendJson(res, e.failure_mode === "secrets.invalid" ? 400 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    if (url.pathname === "/api/settings/people" || url.pathname === "/api/actions/people") {
      if (!opts.settings?.people) return sendError(res, 404, "floor.not_found", "this floor was started without its People settings");
      if (!anyRoleGrants("manage_people", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change who signs in (manage_people)`);
      try {
        if (req.method === "GET" && url.pathname === "/api/settings/people") return sendJson(res, 200, await opts.settings.people.describe());
        if (req.method !== "POST" || url.pathname !== "/api/actions/people") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        const body = await readJson(req);
        if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
        const saved = await opts.settings.people.save(body.members, { id: who.id, roles: who.roles }, { teams: body.teams, groups: body.groups, custom_roles: body.custom_roles });
        return sendJson(res, 202, { ok: true, outcome: saved.changed.length === 0 ? "unchanged" : "saved", units: [], ...saved });
      } catch (e) {
        if (e instanceof PeopleError) return sendJson(res, e.failure_mode === "people.invalid" ? 400 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // An Engineering Lead lets a security finding stand: policy, granted from the ticket whose scan found it.
    if (url.pathname === "/api/actions/security-exception") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings) return sendError(res, 404, "floor.not_found", "this floor was started without its Settings page");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not let a finding stand (configure_policy)`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      if (!runVisible(who.roles, subjectOf(unit.run_id))) return sendError(res, 403, "authz.denied", `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
      try {
        const granted = exceptionFor(opts.consumerRoot, unitId, String(body.gate_id ?? ""), String(body.fingerprint ?? ""), String(body.reason ?? ""), who);
        const current = (await opts.settings.describe()).values.security_exceptions;
        if (current.some((e) => e.fingerprint === granted.fingerprint)) return sendJson(res, 409, { ok: false, failure_mode: "security_exception.exists", trace_id: newTraceId(), detail: `${granted.rule} in ${granted.file} already stands`, recovery_actions: [] });
        const saved = await opts.settings.save({ security_exceptions: [...current, granted] }, { id: who.id, roles: who.roles });
        return sendJson(res, 200, { ok: true, outcome: "exception_granted", units: [unitId], detail: `${granted.rule} in ${granted.file} may stand; Change policy checks ${unitId} again`, ...(saved.settings_version !== undefined ? { settings_version: saved.settings_version } : {}) });
      } catch (e) {
        if (e instanceof SecurityExceptionError) return sendJson(res, e.failure_mode === "security_exception.not_found" ? 404 : 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof SettingsError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    if (url.pathname === "/api/settings" || url.pathname === "/api/settings/download" || url.pathname === "/api/actions/settings" || url.pathname === "/api/actions/require-certify") {
      if (!opts.settings) return sendError(res, 404, "floor.not_found", "this floor was started without its Settings page");
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the factory's settings (configure_policy)`);
      try {
        if (req.method === "GET" && url.pathname === "/api/settings") return sendJson(res, 200, await opts.settings.describe());
        // On the platform the workflow and terafactory's notes are kept with the settings, and download with them (ADR-090).
        const kept = url.searchParams.get("file");
        if (req.method === "GET" && url.pathname === "/api/settings/download" && (kept === "WORKFLOW.md" || kept === "AGENTS.md")) {
          const path = managedFilePath(opts.consumerRoot, kept);
          if (!settingsManaged(opts.consumerRoot) || !existsSync(path)) return sendError(res, 404, "floor.not_found", `${kept} is the repository's own here`);
          res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${kept}"`, "cache-control": "no-store" });
          return void res.end(readFileSync(path, "utf8"));
        }
        if (req.method === "GET" && url.pathname === "/api/settings/download" && opts.settings.download) {
          res.writeHead(200, { "content-type": "application/yaml; charset=utf-8", "content-disposition": 'attachment; filename="agentic.config.yaml"', "cache-control": "no-store" });
          return void res.end(opts.settings.download());
        }
        // Certification blocks the merge on the host: the default branch requires terafactory/certify.
        if (req.method === "POST" && url.pathname === "/api/actions/require-certify") {
          if (!opts.settings.requireCertify) return sendError(res, 404, "floor.not_found", "this floor cannot change the branch's rules");
          const r = await opts.settings.requireCertify({ id: who.id, roles: who.roles });
          return sendJson(res, r.ok ? 202 : 409, r.ok ? { ok: true, outcome: "required", units: [], detail: r.detail } : { ok: false, failure_mode: "settings.not_permitted", trace_id: newTraceId(), detail: r.detail, recovery_actions: [] });
        }
        if (req.method !== "POST" || url.pathname !== "/api/actions/settings") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        const body = await readJson(req);
        if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
        const saved = await opts.settings.save(body as SettingsInput, { id: who.id, roles: who.roles });
        if (opts.connections) {
          opts.controls = (await opts.connections.reloadControls()) ?? opts.controls;
          opts.context = await opts.connections.reloadContext();
        }
        return sendJson(res, 202, { ok: true, outcome: saved.changed.length === 0 ? "unchanged" : "saved", units: [], ...saved });
      } catch (e) {
        if (e instanceof SettingsError) return sendJson(res, e.failure_mode === "settings.write_failed" ? 409 : 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // The factory's lessons, to promote into AGENTS.md or dismiss (ADR-082 D4): whoever sets policy.
    if (url.pathname === "/api/lessons" || url.pathname === "/api/actions/lesson") {
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not act on the factory's lessons (configure_policy)`);
      if (req.method === "GET" && url.pathname === "/api/lessons") return sendJson(res, 200, { lessons: listLessons(opts.consumerRoot) });
      if (req.method !== "POST" || url.pathname !== "/api/actions/lesson") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      try {
        const config = await loadConfig(opts.consumerRoot, terafactoryRoot());
        // The lessons file reaches the records branch; a push that fails is said, the local change stands.
        const republish = async (): Promise<{ readonly lessons_pushed: boolean; readonly detail?: string }> => {
          try {
            const r = await publishLessons(opts.consumerRoot, { recordsBranch: config.factory.records_branch, gitHost: config.project.git_host });
            return { lessons_pushed: r?.pushed ?? false };
          } catch (err) {
            return { lessons_pushed: false, detail: redactText(err instanceof Error ? err.message : String(err)) };
          }
        };
        if (body.action === "promote") {
          promoteLesson(opts.consumerRoot, body.heading, body.words, { id: who.id, roles: who.roles });
          const published = await publishPolicy(opts.consumerRoot, "promote a lesson into AGENTS.md", { id: who.id, roles: who.roles });
          return sendJson(res, 202, { ok: true, outcome: "promoted", units: [], published, ...(await republish()) });
        }
        if (body.action === "dismiss") {
          dismissLesson(opts.consumerRoot, body.heading);
          return sendJson(res, 202, { ok: true, outcome: "dismissed", units: [], ...(await republish()) });
        }
        return sendError(res, 400, "floor.bad_request", "action is promote or dismiss");
      } catch (e) {
        if (e instanceof LessonsError) return sendJson(res, e.failure_mode === "lessons.not_found" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    if (req.method === "GET" && url.pathname === "/api/tracker/backlog") {
      if (!opts.controls) return sendJson(res, 200, { kind: "not_set_up", detail: "this floor was started without its controls" });
      // Titles of work not yet taken: readable by whoever may send it onto the factory.
      if (!anyRoleGrants("target_backlog", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not send backlog tickets (target_backlog), so the backlog is not shown`);
      const tracker = backlogTracker(opts.controls);
      const timing = serverTiming();
      const kept = await timing.timeAsync("tracker", () => backlog.get(JSON.stringify(tracker), () => fetchBacklog(opts.consumerRoot, tracker)));
      // What the floor holds is taken from the kept answer per request, from this request's own fold.
      const shown = timing.time("filter", () => withoutTaken(kept.backlog, takenKeys(loadEvents(opts.consumerRoot), full())));
      const headers = { "server-timing": timing.header(), "x-tera-backlog-age-ms": String(kept.age_ms) };
      // A ticket whose criteria are being drafted, or whose draft fell short, says so on its card.
      // A card shows a line of the description, so a long one is cut: hundreds of tickets' full text would only slow the page.
      // A product's plan still queued says so, rather than inviting a description already given.
      const planQueued = shown.kind === "not_set_up" && shown.detail === NO_TRACKER_YET ? [...queuedIds(opts.consumerRoot)].find((id) => id.startsWith(PLAN_UNIT_PREFIX) && full().units[id] === undefined) : undefined;
      if (planQueued) return sendJson(res, 200, { kind: "not_set_up", detail: `Your product's plan is queued as ${planQueued}: its stories show here once it is planned, for you to review and approve.` }, headers);
      // A story of a plan still waiting for review is sent by approving the plan, never alone from the backlog.
      const reviewing = planInReview(loadEvents(opts.consumerRoot), (key) => full().units[key] !== undefined);
      const withDrafts = shown.kind !== "ok" ? shown : { ...shown, age_ms: kept.age_ms, tickets: shown.tickets.map((t) => { const d = drafts.get(t.key); const brief = { ...t, description: briefText(t.description), ...(reviewing?.keys.has(t.key) ? { in_review: reviewing.unit } : {}) }; return d ? { ...brief, draft: d } : brief; }), ...(kept.error !== undefined ? { stale: { age_ms: kept.age_ms, detail: kept.error } } : {}) };
      return sendJson(res, 200, withDrafts, headers);
    }
    // One waiting ticket whole, for its details in the Backlog: the list sends each description cut short.
    if (req.method === "GET" && url.pathname === "/api/tracker/ticket") {
      if (!opts.controls) return sendError(res, 404, "floor.not_found", "this floor was started without its controls");
      if (!anyRoleGrants("target_backlog", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not read backlog tickets (target_backlog)`);
      const key = url.searchParams.get("key") ?? "";
      const tracker = backlogTracker(opts.controls);
      const kept = await backlog.get(JSON.stringify(tracker), () => fetchBacklog(opts.consumerRoot, tracker));
      const ticket = kept.backlog.kind === "ok" ? kept.backlog.tickets.find((t) => t.key === key) : undefined;
      if (!ticket) return sendError(res, 404, "floor.not_found", `${key || "that ticket"} is not waiting in the backlog`);
      const reviewing = planInReview(loadEvents(opts.consumerRoot), (k) => full().units[k] !== undefined);
      return sendJson(res, 200, reviewing?.keys.has(ticket.key) ? { ...ticket, in_review: reviewing.unit } : ticket);
    }
    if (url.pathname === "/api/actions/line") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      // A line that runs on its own (the platform's fleet) is never started here; Start the line then only resumes what a person stopped.
      if (!opts.controls?.startLine && !opts.context?.line) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot start the line" });
      const lineBody = await readJson(req);
      if (!lineBody) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      try {
        authorizeAction("stop_factory", who.roles, {});
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        throw e;
      }
      // A line that is backing off or no longer making passes: verify the audit trail, then restart the loop.
      if (lineBody.action === "restart") {
        if (!opts.controls?.restartLine) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot restart the line" });
        const restarted = await opts.controls?.restartLine();
        if (!restarted.ok) return sendJson(res, 409, { ok: false, failure_mode: restarted.failure_mode, trace_id: newTraceId(), detail: restarted.detail, recovery_actions: [] });
        await waitForLine(opts.consumerRoot);
        return sendJson(res, 202, { ok: true, outcome: "line_restarted", units: recordLineRestart(opts.consumerRoot, who), pid: restarted.pid });
      }
      if (lineBody.action !== undefined) return sendError(res, 400, "floor.bad_request", "the line action is to start it, or action: restart");
      // Start is the one way back after Stop the line: it starts the loop and resumes what a person stopped.
      const started = opts.controls?.startLine ? opts.controls.startLine() : { ok: false as const, detail: "the line runs on its own" };
      // Reply once the loop reports itself, so the header's re-read shows Stop the line straight away.
      if (started.ok) await waitForLine(opts.consumerRoot);
      const resumed = nothingToDoIsEmpty(() => resumeLineNow(opts.consumerRoot, who));
      if (!started.ok && resumed.length === 0) return sendJson(res, 409, { ok: false, failure_mode: "line.already_running", trace_id: newTraceId(), detail: started.detail, recovery_actions: [] });
      return sendJson(res, 202, { ok: true, outcome: "line_started", units: resumed, ...(started.ok ? { pid: started.pid } : {}) });
    }
    /**
     * New work is the start of development: the loop starts when none
     * is running and the person may run the line. Units a person stopped stay
     * stopped; only Start the line resumes them.
     */
    const lineForNewWork = async (): Promise<"started" | "running" | "paused" | "not_permitted" | "unavailable"> => {
      const now = await lineNow(opts.consumerRoot, opts.context);
      if (now) return now.state === "paused" ? "paused" : "running";
      if (!opts.controls?.startLine) return "unavailable";
      if (!anyRoleGrants("stop_factory", who.roles, {})) return "not_permitted";
      const started = opts.controls.startLine();
      // Another floor or terminal started it between the read and the start: it is running either way.
      if (!started.ok) return "running";
      await waitForLine(opts.consumerRoot);
      return "started";
    };
    // Clarify a unit's ticket: saying what to build, so enter_work, on a unit the person may see.
    if (url.pathname === "/api/actions/clarify") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.clarify) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot clarify tickets" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        if (!runVisible(who.roles, subjectOf(unit.run_id))) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("enter_work", who.roles, {});
        await opts.controls.clarify(who, unitId, typeof body.text === "string" ? body.text : "");
        return sendJson(res, 202, { ok: true, outcome: "clarified", units: [unitId] });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError || e instanceof BacklogError) return sendJson(res, e.failure_mode === "control.unit_not_found" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Answer a builder's questions (ADR-093): the ticket's input, so enter_work as for a clarification, on a unit the person may see.
    if (url.pathname === "/api/actions/answer") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.answer) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot answer a unit's questions" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        if (!runVisible(who.roles, subjectOf(unit.run_id))) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("enter_work", who.roles, {});
        const effect = await opts.controls.answer(who, unitId, typeof body.text === "string" ? body.text : "");
        return sendJson(res, 202, { ok: true, outcome: effect, units: [unitId] });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError || e instanceof BacklogError) return sendJson(res, e.failure_mode === "control.unit_not_found" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Give a halted unit's ticket back: the tracker first, then the unit ends; whoever may stop it may give it back.
    // A project's first change merged by its Engineering Lead (ADR-110): configure_policy, since it sets the base every later change is certified against.
    if (url.pathname === "/api/actions/merge-first-change") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.mergeFirstChange) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot merge a first change" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      if (!runVisible(who.roles, subjectOf(unit.run_id))) return sendError(res, 403, "authz.denied", `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
      if (!anyRoleGrants("configure_policy", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not merge a first change (configure_policy)`);
      try {
        const merged = await opts.controls.mergeFirstChange(who, unitId);
        // The proof reads the checks the change added, for a person to apply on the Environment page.
        const proof = opts.settings?.bootstrap ? await opts.settings.bootstrap.start(false, { id: who.id, roles: who.roles }).catch((e: unknown) => ({ started: false, detail: e instanceof Error ? e.message : String(e) })) : { started: false };
        return sendJson(res, 202, { ok: true, outcome: "merged", units: [merged.unit], commit: merged.commit, proof_started: proof.started });
      } catch (e) {
        if (e instanceof ControlError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    if (url.pathname === "/api/actions/give-back") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.giveBack) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot give tickets back" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        const subject = subjectOf(unit.run_id);
        if (!runVisible(who.roles, subject)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("stop_own_unit", who.roles, subject);
        const given = await opts.controls.giveBack(who, unitId, typeof body.reason === "string" ? body.reason : "");
        return sendJson(res, 202, { ok: true, outcome: "given_back", units: [given.unit], detail: given.outcome });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError || e instanceof BacklogError) return sendJson(res, e.failure_mode === "control.unit_not_found" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Grant a baseline exception (ADR-069): the service refuses it without an open fix and a detailed comparison.
    if (url.pathname === "/api/actions/sign-control") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.signControl) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot record sign-offs" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const ruleId = typeof body.rule_id === "string" ? body.rule_id : "";
      const note = typeof body.note === "string" && body.note.trim() !== "" ? body.note.trim().slice(0, MAX_SIGN_NOTE) : undefined;
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        if (!unitVisible(unitId, unit.run_id)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("sign_control", who.roles, {});
        const signed = await opts.controls.signControl(who, unitId, ruleId, note);
        return sendJson(res, 202, { ok: true, outcome: "signed", units: [unitId], detail: `${ruleId} signed as ${signed.role}; ${signed.outcome}` });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof AttestationError) return sendJson(res, e.failure_mode === "attestation.role_missing" ? 403 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof ControlError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Reverse-engineering tickets from the graph's domains: entering work, enter_work, checked here.
    // A new product described on the floor (J15): planned into the backlog by the project's agent; entering work.
    // The idea given when the project was started: read by the board to offer it, planned or not.
    if (req.method === "GET" && url.pathname === "/api/product/idea") {
      if (!anyRoleGrants("enter_work", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not enter work (enter_work)`);
      const idea = ideaOf(opts.consumerRoot);
      // A plan waits for an agent; what gives it one is said only while there is none, whether the plan came from the idea or the board.
      // A project whose setup has not written its policy yet has no agent to name either.
      const agentless = (await loadConfig(opts.consumerRoot, terafactoryRoot()).catch(() => null))?.factory.harness === "none";
      // Describing a product is offered only where there is none yet: a project started from an idea, or a repository with no code. One with code takes work through Ask, Add work and its Backlog.
      const offer = idea !== null || hasNoCode(opts.consumerRoot);
      const step = agentless ? { agent_step: chooseAgentStep(opts.consumerRoot) } : {};
      return sendJson(res, 200, idea ? { description: idea.description, offer, ...(idea.planned_unit ? { planned_unit: idea.planned_unit } : {}), ...step } : { description: null, offer, ...step });
    }
    // The kept idea changed while its plan is only queued: nothing has read it yet, so the new words take its place.
    if (url.pathname === "/api/actions/product-idea") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!anyRoleGrants("enter_work", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not enter work (enter_work)`);
      const body = await readJson(req);
      const units = full().units;
      try {
        const unit = await redescribeIdea(opts.consumerRoot, body?.["description"], who.id, (key) => units[key] !== undefined, opts.now());
        return sendJson(res, 202, { ok: true, outcome: "queued", unit, detail: `queued as ${unit} in place of the earlier words` });
      } catch (e) {
        if (e instanceof ProductIdeaError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Ask (ADR-111): a person's conversations with the project's agent, read-only; asking and planning from one are entering work.
    if (url.pathname === "/api/conversations" || url.pathname.startsWith("/api/conversations/") || url.pathname === "/api/documents" || /^\/api\/actions\/ask(-attach|-plan)?$/.test(url.pathname)) {
      if (!anyRoleGrants("enter_work", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not ask for work (enter_work)`);
      const conflict = (e: ControlError): void => sendJson(res, e.failure_mode === "control.unit_not_found" ? 404 : e.failure_mode === "control.nothing_to_do" ? 409 : 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
      try {
        if (req.method === "GET" && url.pathname === "/api/conversations") return sendJson(res, 200, { conversations: conversationsOf(opts.consumerRoot, who.id) });
        if (req.method === "GET" && url.pathname === "/api/documents") return sendJson(res, 200, { documents: repositoryDocuments(opts.consumerRoot) });
        if (req.method === "GET") {
          const c = conversationOf(opts.consumerRoot, decodeURIComponent(url.pathname.slice("/api/conversations/".length)), who.id);
          return sendJson(res, 200, { ...c, requirements: requirementsOf(c) });
        }
        if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
        // A message may carry a document: a Word or PDF file base64-encoded, a third larger than itself.
        const body = await readJson(req, MAX_ASK_ACTION_BYTES);
        if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json), a document at most 10 MB");
        const id = typeof body.conversation === "string" ? body.conversation : null;
        if (url.pathname.endsWith("/ask-attach")) {
          if (!id) return sendError(res, 400, "floor.bad_request", "ask-attach takes conversation, and name and text, or path");
          return sendJson(res, 202, { ok: true, outcome: "attached", units: [], conversation: attachDocument(opts.consumerRoot, who.id, id, await documentGiven(body)) });
        }
        if (url.pathname.endsWith("/ask-plan")) {
          if (!id) return sendError(res, 400, "floor.bad_request", "ask-plan takes conversation");
          if (!opts.controls?.describeProduct) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot plan work" });
          const c = conversationOf(opts.consumerRoot, id, who.id);
          const requirements = requirementsOf(c);
          if (!requirements) throw new ControlError("the agent has not summarised the requirements yet: answer its questions first", "control.nothing_to_do");
          const writing = planBeingWritten();
          if (writing) return refuseWhilePlanning(writing.unit);
          const r = await opts.controls.describeProduct(who, requirements, true, `in a conversation on the floor by ${who.id} (${c.id.slice(0, 8)})`);
          markPlanned(opts.consumerRoot, who.id, id, r.unit);
          return sendJson(res, 202, { ok: true, outcome: r.queued ? "planning" : "planned_before", units: [r.unit], unit: r.unit });
        }
        if (!opts.controls?.askAgent) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor has no agent to ask" });
        // A document given with the message is read with it, the first message too.
        const given = typeof body.document === "object" && body.document !== null ? await documentGiven(body.document as Record<string, unknown>) : undefined;
        const asked = askInConversation(opts.consumerRoot, who.id, id, String(body.text ?? ""), opts.now(), given);
        // Answered beside the request, which a person follows by reading the conversation again.
        const product = await loadConfig(opts.consumerRoot, terafactoryRoot()).then((c) => c.project.name, () => "this project");
        const prompt = conversationPrompt(opts.consumerRoot, asked, { product, floor: floorSummary(full()) });
        const ask = opts.controls.askAgent;
        void ask(`ASK-${asked.id.slice(0, 8)}-${asked.turns.length}`, prompt)
          .catch((e: unknown): AskAnswer => ({ ok: false, detail: e instanceof Error ? e.message : String(e) }))
          .then((a) => answerInConversation(opts.consumerRoot, who.id, asked.id, a.ok ? { text: a.answer, cost_usd: a.cost_usd } : { failed: a.detail }));
        return sendJson(res, 202, { ok: true, outcome: "asked", units: [], conversation: asked });
      } catch (e) {
        if (e instanceof ControlError) return conflict(e);
        if (e instanceof ProductPlanError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Where the latest product plan stands (ADR-109): its reading, or its stories waiting for the plan to be approved.
    if (req.method === "GET" && url.pathname === "/api/product/plan") {
      if (!anyRoleGrants("enter_work", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not enter work (enter_work)`);
      const units = full().units;
      const events = loadEvents(opts.consumerRoot);
      // A plan being written stands in for the last answer, so a reload never offers to plan again meanwhile.
      const writing = planBeingWritten();
      // With where its writing stands, so the person waiting sees it move.
      if (writing) return sendJson(res, 200, { ...writing, progress: planningProgress(events, writing.unit) });
      // The words asked, from the planning unit's kept ticket text when the plan's record predates them.
      const status = withAskedWords(productPlanStatus(events, (key) => units[key] !== undefined), (unit) => units[unit] ? ticketText(join(runtimeDir(opts.consumerRoot), "runs", units[unit]!.run_id), unit) : "");
      if ((status.kind !== "proposed" && status.kind !== "approved") || !opts.controls) return sendJson(res, 200, status);
      // Story by story, from the backlog's tickets: what approving commits to, and once approved which were sent.
      // A story the line has taken is named as its run recorded it; one neither can read keeps its key.
      const waiting = await fetchBacklog(opts.consumerRoot, backlogTracker(opts.controls)).catch(() => null);
      const tickets = new Map(waiting?.kind === "ok" ? waiting.tickets.map((t) => [t.key, t] as const) : []);
      const runs = full().runs;
      return sendJson(res, 200, withStories(status, events, (key) => {
        const t = tickets.get(key);
        if (t) return { title: t.title, description: t.description, ...(t.ready ? { sent: true } : {}) };
        const title = units[key] ? runs[units[key]!.run_id]?.title : undefined;
        return title ? { title, sent: true } : undefined;
      }));
    }
    // A plan waiting for review, discarded with its stories by whoever may send backlog tickets.
    if (url.pathname === "/api/actions/discard-plan") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot change the backlog" });
      if (!anyRoleGrants("target_backlog", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not change the backlog (target_backlog)`);
      const units = full().units;
      try {
        const r = await discardPlan(opts.consumerRoot, who, backlogTracker(opts.controls), (key) => units[key] !== undefined);
        return sendJson(res, 202, { ok: true, outcome: "discarded", unit: r.unit, detail: `${r.unit} discarded with its ${r.stories} stories: change the words and plan them again` });
      } catch (e) {
        if (e instanceof PlanDiscardError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    if (url.pathname === "/api/actions/describe-product") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.describeProduct) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot plan a product" });
      if (!anyRoleGrants("enter_work", who.roles, {})) return sendError(res, 403, "authz.denied", `${who.id} may not enter work (enter_work)`);
      // One plan is written at a time: a second click, or a second person, waits for its answer.
      const writing = planBeingWritten();
      if (writing) return refuseWhilePlanning(writing.unit);
      const body = await readJson(req);
      const description = typeof body?.["description"] === "string" ? body["description"] : "";
      try {
        const r = await opts.controls.describeProduct(who, description, body?.["confirmed"] === true);
        return sendJson(res, 202, { ok: true, outcome: r.queued ? "planning" : "planned_before", unit: r.unit, detail: r.queued ? `${r.unit} plans it: its stories reach the backlog when the line takes it, for you to approve` : `${r.unit} already planned this description` });
      } catch (e) {
        if (e instanceof ProductPlanError) return sendJson(res, 400, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Approve the criteria an inspector drafted for a ticket that stated none: approve_criteria, checked here.
    if (url.pathname === "/api/actions/approve-criteria") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.approveCriteria) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot approve criteria" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        if (!unitVisible(unitId, unit.run_id)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("approve_criteria", who.roles, {});
        const approved = await opts.controls.approveCriteria(who, unitId);
        return sendJson(res, 202, { ok: true, outcome: "approved", units: [unitId], detail: `${unitId}'s drafted criteria ${approved.outcome}` });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // Raise the limit a stopped unit hit, in place: raise_limit, the amount the person saw, saved as a settings change.
    if (url.pathname === "/api/actions/raise-limit") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.settings) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot change settings" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        if (!unitVisible(unitId, unit.run_id)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("raise_limit", who.roles, {});
        const proposal = unit.state === "halted" ? limitRaiseFor(unit.halt ?? null, (await opts.settings.describe()).values) : null;
        if (!proposal) throw new ControlError(`${unitId} is not stopped on a limit this can raise`, "control.nothing_to_do");
        // The amount the person saw is the amount saved: a page out of date, or a hand-made request, is refused.
        if (body.to !== proposal.to) throw new ControlError(`${proposal.label} would now be raised from ${proposal.from} to ${proposal.to}, not ${String(body.to)}: reload the unit and look again`, "control.nothing_to_do");
        const saved = await opts.settings.save({ [proposal.key]: proposal.to } as SettingsInput, { id: who.id, roles: who.roles } as ConfigChangeActor);
        recordOperatorAction(opts.consumerRoot, who, { runId: unit.run_id, unitId, action: "raise_limit", target: unitId, outcome: `${proposal.label} raised from ${proposal.from} to ${proposal.to} ${proposal.unit}` });
        return sendJson(res, 202, { ok: true, outcome: "limit_raised", units: [unitId], detail: `${proposal.label} is now ${proposal.to} ${proposal.unit}${saved.settings_version !== undefined ? ` (settings version ${saved.settings_version})` : ""}; Change policy re-checks the unit under it` });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    if (url.pathname === "/api/actions/grant-exception") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.grantException) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot grant exceptions" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        const subject = subjectOf(unit.run_id);
        if (!runVisible(who.roles, subject)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("grant_exception", who.roles, {});
        const granted = await opts.controls.grantException(who, unitId);
        return sendJson(res, 202, { ok: true, outcome: granted.effective ? "exception_granted" : "exception_pending", units: [unitId], detail: `${granted.gate} while ${granted.fix} is open` });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // File a fix for a red default branch from a halted unit (D1): the fix is filed where work lives and the unit waits on it.
    if (url.pathname === "/api/actions/file-fix") {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls?.fileFix) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot file a fix" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const unitId = typeof body.unit_id === "string" ? body.unit_id : "";
      const unit = full().units[unitId];
      // Named by check, not unit: the red check setup found, before any ticket ran into it (R1).
      if (unitId === "" && typeof body.gate === "string" && body.gate !== "") {
        try {
          authorizeAction("enter_work", who.roles, {});
          if (!opts.controls.fileBaseFix) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor cannot file a fix" });
          const filed = await opts.controls.fileBaseFix(who, body.gate);
          return sendJson(res, 202, { ok: true, outcome: filed.created ? "fix_filed" : "fix_linked", units: [filed.fix], line: await lineForNewWork() });
        } catch (e) {
          if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
          if (e instanceof ControlError || e instanceof BacklogError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
          throw e;
        }
      }
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      try {
        const subject = subjectOf(unit.run_id);
        if (!runVisible(who.roles, subject)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${unitId} is in run ${unit.run_id}, which ${who.id} may not see`);
        authorizeAction("enter_work", who.roles, {});
        const filed = await opts.controls.fileFix(who, unitId);
        return sendJson(res, 202, { ok: true, outcome: filed.created ? "fix_filed" : "fix_linked", units: [filed.fix], line: await lineForNewWork() });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError) return sendJson(res, e.failure_mode === "control.unit_not_found" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof BacklogError) return sendJson(res, 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    const actionMatch = /^\/api\/actions\/(stop|recover|intake)$/.exec(url.pathname);
    if (actionMatch) {
      if (req.method !== "POST") return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
      if (!opts.controls) return sendJson(res, 503, { ok: false, failure_mode: "floor.internal_error", trace_id: newTraceId(), detail: "this floor was started without its controls" });
      const body = await readJson(req);
      if (!body) return sendError(res, 415, "floor.bad_request", "actions take a JSON object body (content-type: application/json)");
      const controls = opts.controls;
      try {
        const reason = typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.trim() : `stopped from the floor by ${who.id}`;
        const unitId = typeof body.unit_id === "string" ? body.unit_id : undefined;
        // An action on a unit needs the unit's run in view: "own" and "assigned" grants mean nothing on work the viewer cannot see.
        const unitSubject = (id: string): Subject => {
          const u = full().units[id];
          if (!u) return {};
          const subject = subjectOf(u.run_id);
          if (!runVisible(who.roles, subject)) throw new AuthzDeniedError("own_ticket_status", who.roles, `${id} is in run ${u.run_id}, which ${who.id} may not see`);
          return subject;
        };
        if (actionMatch[1] === "stop") {
          if (body.scope === "line") {
            authorizeAction("stop_factory", who.roles, {});
            if (!opts.auth.recentlyAuthenticated(req)) return stepUpRefusal(req, res);
            // Stop the line stops the work in progress and the loop itself, so the header offers Start again.
            const stopped = nothingToDoIsEmpty(() => stopLineNow(opts.consumerRoot, who, reason));
            // A loop on another host cannot be signalled from here; the stop_line record pauses it on its next pass.
            const ended = controls.endLine?.();
            if (stopped.length === 0 && !ended?.ok) throw new ControlError(ended && !ended.ok && ended.reason === "other_host" ? ended.detail : "the line is not running and nothing is in progress", "control.nothing_to_do");
            return sendJson(res, 202, { ok: true, outcome: "stopped", units: stopped });
          }
          if (!unitId) return sendError(res, 400, "floor.bad_request", "stop needs unit_id or scope: line");
          authorizeAction("stop_own_unit", who.roles, unitSubject(unitId));
          stopUnitNow(opts.consumerRoot, unitId, who, reason);
          return sendJson(res, 202, { ok: true, outcome: "stopped", units: [unitId] });
        }
        if (actionMatch[1] === "recover") {
          if (body.scope === "line") {
            authorizeAction("stop_factory", who.roles, {});
            if (!opts.auth.recentlyAuthenticated(req)) return stepUpRefusal(req, res);
            return sendJson(res, 202, { ok: true, outcome: "resumed", units: resumeLineNow(opts.consumerRoot, who) });
          }
          // Every unit halted on a red base whose base is now fixed, each as its own Resume would be (R3).
          if (body.scope === "fixed_base") {
            authorizeAction("typed_recovery", who.roles, {});
            const done = await resumeFixedBaseNow(opts.consumerRoot, who, controls.deps, (id) => { const u = full().units[id]; return u !== undefined && runVisible(who.roles, subjectOf(u.run_id)); });
            return sendJson(res, 202, { ok: true, outcome: "resumed", units: done.resumed, refused: done.refused });
          }
          const action = String(body.action ?? "");
          if (!unitId || !RECOVERY_ACTIONS.has(action)) return sendError(res, 400, "floor.bad_request", "recover needs unit_id and one of resume, repair_environment, correct_input, change_policy, supersede_revision");
          // A Delivery Lead takes every recovery but the one that changes policy (ADR-078).
          authorizeAction("typed_recovery", who.roles, { ...unitSubject(unitId), policyChange: action === "change_policy" });
          const commit = typeof body.commit === "string" ? body.commit : undefined;
          if (commit !== undefined && !/^[0-9a-f]{7,64}$/.test(commit)) return sendError(res, 400, "floor.bad_request", "commit must be a hex commit id");
          const effect = await recoverNow(opts.consumerRoot, unitId, action as RecoveryAction, who, controls.deps, commit);
          return sendJson(res, 202, { ok: true, outcome: effect, units: [unitId] });
        }
        const criteria = criteriaOf(body.criteria);
        if (criteria === null) return sendError(res, 400, "floor.bad_request", "criteria are objects with given, when, then and check (and optionally test) as text");
        // A backlog ticket is sent (target_backlog); new work is entered (enter_work); criteria a person wrote or finished are approved (approve_criteria) (ADR-078).
        const sending = typeof body.key === "string" && body.key.trim() !== "";
        authorizeAction(sending ? "target_backlog" : "enter_work", who.roles, {});
        if (sending && criteria.length > 0) authorizeAction("approve_criteria", who.roles, {});
        // A criterion this project could not prove as written is refused before anything moves.
        const problems = criteria.length > 0 && controls.criteriaProblems ? await controls.criteriaProblems(criteria) : [];
        if (problems.length > 0) throw new ControlError(`${problems.join("; ")}.`, "control.bad_criterion");
        // A backlog ticket dragged onto the factory, with the criteria a person approved for it; otherwise new work typed into Add work.
        if (typeof body.key === "string" && body.key.trim() !== "") {
          const key = body.key.trim();
          const tracker = backlogTracker(controls);
          // A ticket another project's line owns is forwarded to that line by an extension, never built by this one (ADR-107).
          const forward = await extensions.forwardTake({ who, key, controls });
          if (forward && "failed" in forward) return sendJson(res, 409, { ok: false, failure_mode: forward.failure_mode, trace_id: newTraceId(), detail: forward.failed, recovery_actions: [] });
          if (forward) return sendJson(res, 202, { ok: true, outcome: "taken", units: [forward.unit], detail: forward.detail });
          if (criteria.length === 0) {
            const ticket = await waitingTicket(opts.consumerRoot, key, tracker, takenKeys(loadEvents(opts.consumerRoot), full()));
            // A ticket that states none in the loop's form has them drafted in the background and taken as drafted.
            // A split's child carries its criteria in its unit block: it is never drafted again (ADR-095).
            if (!criteriaForTicket({ description: ticket.description } as never)) {
              const draft = controls.draftCriteria;
              if (!draft) throw new ControlError("No agent is chosen to draft the acceptance criteria; choose one in Settings, or write them here.", "control.no_drafting_agent");
              drafts.start(key, who.id, opts.now(), async () => {
                const drafting = performance.now();
                const d = await draft({ key, title: ticket.title, description: ticket.description });
                // A draft that fell short never keeps the ticket out: it is taken without criteria and its inspector drafts them in the loop, as a ticket assigned in the tracker is (ADR-095).
                const takenWithout = async (why: string): Promise<{ readonly ok: true }> => {
                  await takeIntoFactory(opts.consumerRoot, who, key, tracker, controls.policyDigest);
                  process.stderr.write(`${JSON.stringify({ event: "intake.draft_set_aside", ticket: key, detail: why.slice(0, 300) })}\n`);
                  await lineForNewWork();
                  return { ok: true };
                };
                if (!d.ok) return takenWithout(d.detail);
                try {
                  await takeIntoFactory(opts.consumerRoot, who, key, tracker, controls.policyDigest, { criteria: d.criteria, draftedBy: d.drafted_by, approval: "automatic", setAside: d.set_aside, draftedMs: performance.now() - drafting });
                } catch (e) {
                  // A tracker that refused the move: nothing was taken, and the person sees why.
                  if (e instanceof BacklogError) return { ok: false, detail: e.message, criteria: d.criteria, drafted_by: d.drafted_by };
                  // A drafted criterion the loop could not read back is checked before anything moves: take the ticket without it.
                  if (e instanceof ControlError) return takenWithout(e.message);
                  throw e;
                }
                await lineForNewWork();
                return { ok: true };
              });
              return sendJson(res, 202, { ok: true, outcome: "drafting", units: [key] });
            }
          }
          const approval = criteria.length > 0 ? { criteria, draftedBy: typeof body.drafted_by === "string" && body.drafted_by !== "" ? body.drafted_by : null, approval: "person" as const } : undefined;
          const taken = await takeIntoFactory(opts.consumerRoot, who, key, tracker, controls.policyDigest, approval);
          drafts.clear(key);
          return sendJson(res, 202, { ok: true, outcome: "taken", units: [taken], line: await lineForNewWork() });
        }
        // On Jira, Linear or GitHub the issue is created there and taken as a dropped ticket is (ADR-067 D3).
        if (controls.tracker.kind !== "kanban") {
          const type = body.type === "bug" ? "bug" : "story";
          const taken = await createAndTake(opts.consumerRoot, who, { title: String(body.title ?? ""), ...(typeof body.description === "string" ? { description: body.description } : {}), criteria, type }, backlogTracker(controls), controls.policyDigest);
          return sendJson(res, 202, { ok: true, outcome: "created", units: [taken], line: await lineForNewWork() });
        }
        const key = addWorkNow(opts.consumerRoot, who, {
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          criteria,
          title: String(body.title ?? ""), trackerKind: controls.tracker.kind, kanbanPath: controls.tracker.kanbanPath, activeState: controls.tracker.activeState, keyPrefix: controls.tracker.keyPrefix, ...(controls.tracker.assignee ? { assignee: controls.tracker.assignee } : {}), ...(controls.policyDigest ? { policyDigest: controls.policyDigest } : {}) });
        return sendJson(res, 202, { ok: true, outcome: "added", units: [key], line: await lineForNewWork() });
      } catch (e) {
        if (e instanceof AuthzDeniedError) return sendError(res, 403, "authz.denied", e.message);
        if (e instanceof ControlError) return sendJson(res, e.failure_mode === "control.unit_not_found" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        if (e instanceof BacklogError) return sendJson(res, e.failure_mode === "control.not_in_backlog" ? 404 : 409, { ok: false, failure_mode: e.failure_mode, trace_id: newTraceId(), detail: e.message, recovery_actions: [] });
        throw e;
      }
    }
    // What is left between the project and its first certified change, from recorded facts.
    if (req.method === "GET" && url.pathname === "/api/onboarding") {
      // Whoever takes a step sees the list: the Product Owner describes and approves.
      if (!(["configure_connections", "configure_policy", "enter_work"] as const).some((c) => anyRoleGrants(c, who.roles, {}))) return sendError(res, 403, "authz.denied", `${who.id} may not see the project's setup progress (configure_connections, configure_policy or enter_work)`);
      const policy = await opts.context?.policy().catch(() => undefined);
      const tracker = opts.controls?.tracker;
      const managed = settingsManaged(opts.consumerRoot);
      const listed = projectChecklist({
        trackerConnected: tracker !== undefined && tracker.kind !== "kanban" && tracker.backlogStates.length > 0,
        ...(managed ? { agentKeySaved: describeAgentCredentials(opts.consumerRoot, opts.now()).some((a) => a.saved !== undefined) } : {}),
        harness: typeof policy?.document["harness"] === "string" ? policy.document["harness"] : "none",
        events: loadEvents(opts.consumerRoot),
        // A new product started from a description: its own steps, through approving the plan and merging the first change.
        ...(ideaOf(opts.consumerRoot) !== null || loadEvents(opts.consumerRoot).some((e) => e.unit_id?.startsWith("PLAN-"))
          ? { greenfield: { requiredChecks: await loadConfig(opts.consumerRoot, terafactoryRoot()).then((c) => c.certify.required_gates.length, () => 0) } } : {}),
      });
      return sendJson(res, 200, { ...listed, steps: listed.steps.map((s) => ({ ...s, yours: s.takes !== undefined && anyRoleGrants(s.takes, who.roles, {}) })) });
    }
    const unitMatch = /^\/api\/units\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && unitMatch) {
      const unitId = decodeURIComponent(unitMatch[1]!);
      const unit = full().units[unitId];
      if (!unit) return sendError(res, 404, "floor.not_found", `no unit ${unitId}`);
      const subject = unitSubject(unitId, unit.run_id);
      if (!runVisible(who.roles, subject)) {
        return sendError(res, 403, "authz.denied", `unit ${unitId}: no role of ${who.id} may see run ${unit.run_id} (${who.roles.join(", ") || "no roles"})`, unit.run_id);
      }
      // factory.auto_merge as configured now, so a certified unit's page says whether it waits for a person.
      const policy = await opts.context?.policy().catch(() => undefined);
      const autoMerge = typeof policy?.document["auto_merge"] === "boolean" ? policy.document["auto_merge"] : undefined;
      const timing = serverTiming();
      // The unit's git reads run off the event loop first, so building the page does none of its own.
      await timing.timeAsync("git", () => warmUnitDiffs(opts.consumerRoot, full(), unitId));
      const detail = timing.time("build", () => unitDetail(unitId, {
        consumerRoot: opts.consumerRoot, state: full(), runEvents: events.run(unit.run_id), roles: who.roles, subject, timing, ...(autoMerge !== undefined ? { autoMerge } : {}),
        audit: (fieldClass) => recordSensitiveRead(opts.consumerRoot, who, { runId: unit.run_id, unitId, view: url.pathname, fieldClass, target: `unit:${unitId}` }),
      }));
      // A change held only for a signature is waiting for approval on its page as on the board, never "stopped".
      const approved = detail ? withApproval(detail, approvals.get(unitId)) : detail;
      // The limit a stopped unit hit, with the amount it would become, read from the settings in force.
      const raise = approved && approved.unit.state === "halted" && opts.settings ? limitRaiseFor(unit.halt ?? null, (await opts.settings.describe().catch(() => undefined))?.values ?? ({} as never)) : null;
      return sendJson(res, 200, approved && raise ? withLimitRaise(approved, raise, anyRoleGrants("raise_limit", who.roles, {})) : approved, { "server-timing": timing.header() });
    }
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (req.method !== "GET" || parts[0] !== "api" || parts[1] !== "runs") {
      return sendError(res, 404, "floor.not_found", `no route ${req.method} ${url.pathname}`);
    }
    const freshness = (s: ReturnType<typeof projectFactoryState>): Record<string, string> => ({
      "x-tera-projection-last-event-id": s.projection.last_event_id ?? "",
      "x-tera-projection-age-ms": String(s.projection.age_ms),
    });

    const visible = (id: string): boolean => runVisible(who.roles, subjectOf(id));
    if (parts.length === 2) {
      const s = full();
      // Runs in the order they were created, as the events record them.
      const ids = Object.keys(s.runs).filter(visible);
      return sendJson(res, 200, ids.filter((id) => s.runs[id]).map((id) => ({ run_id: id, run: s.runs[id]! })), freshness(s));
    }
    const runId = parts[2]!;
    if (events.run(runId).length === 0) return sendError(res, 404, "floor.not_found", `no run ${runId}`, runId);
    if (!visible(runId)) {
      return sendError(res, 403, "authz.denied", `run ${runId}: no role of ${who.id} grants all_active_units or own_ticket_status (${who.roles.join(", ") || "no roles"})`, runId);
    }
    const subject = subjectOf(runId);
    const readable = (e: EventEnvelope): boolean => eventReadable(e.type, who.roles, subject);
    const audit = (c: SensitiveFieldClass): void => recordSensitiveRead(opts.consumerRoot, who, { runId, view: url.pathname, fieldClass: c, target: `run:${runId}` });
    if (parts.length === 3) {
      const s = full();
      const run = s.runs[runId];
      return run ? sendJson(res, 200, run, freshness(s)) : sendError(res, 404, "floor.not_found", `run ${runId} has no run.created event`, runId);
    }
    const cursor = url.searchParams.get("after") ?? (req.headers["last-event-id"] as string | undefined) ?? null;
    if (parts.length === 4 && parts[3] === "events") {
      const after = eventsAfter(events.run(runId), cursor);
      if (after === undefined) return sendError(res, 409, "floor.unknown_cursor", `no event ${cursor} in run ${runId}`, runId);
      const out = after.filter(readable);
      for (const c of new Set(out.map(sensitiveClass).filter((c): c is SensitiveFieldClass => c !== undefined))) audit(c);
      return sendJson(res, 200, out);
    }
    if (parts.length === 4 && parts[3] === "stream") return stream(req, res, runId, cursor, readable, audit, { ...opts, events });
    return sendError(res, 404, "floor.not_found", `no route GET ${url.pathname}`, runId);
  }
}
