// `terafactory run --once` — one pass of the loop (§5 row
// 1, §6.3; W3/W4, NFR-INSTALL-01). Composes the shipped pieces and adds no
// logic of its own beyond wiring: config + WORKFLOW.md → tracker poll and
// candidate selection → per ticket: idempotent intake, the unit's worktree
// on branch `tera/<key>`, the attempt prompt, then the dependency-frontier
// dispatcher driving run-until-merged under WIP and budget → the learn
// exit phase. The coding agent owns everything inside the attempt.
//
// Not yet wired (its story owns it): the merge queue (/136).
// Continuous polling wraps this pass (loop/line.ts). Each ticket's status is
// written back as it is admitted and when it settles (FR-INTAKE-03).

import { readAgentNotes } from "../services/agent-notes.ts";
import { defaultModelFor } from "../services/default-model.ts";
import { cachedCatalogs } from "../services/model-catalog.ts";
import { managedFilePath } from "../config/managed-settings.ts";
import { ticketClassOf } from "../routing/ticket-class.ts";
import { redactText } from "../harness/redaction.ts";
import { buildReport, renderReportMarkdown, reportFor } from "../certify/report.ts";
import { agentVendor } from "../certify/label.ts";
import { publishReportToPr } from "../services/report-publish.ts";
import { activityRecorder, type ActivityRecorder } from "../harness/activity.ts";
import { removeHookConfig, writeHookConfig } from "../harness/hooks.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { PolicyResolutionError, resolveTrustedPolicy, type TrustedPolicy } from "../certify/policy-ref.ts";
import { loadConfig, type LoadedConfig, type RunnerConfig } from "../config/config-loader.ts";
import { modelFor } from "../config/checks.ts";
import { candidateAgent, parseCandidate } from "../routing/candidate.ts";
import type { GateExec } from "../evidence/command-gate.ts";
import type { Station, StationTestCommand } from "../config/stations.ts";
import { terafactoryRoot as defaultTerafactoryRoot } from "../adapters/loader.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import { AuditChainBrokenError, assertAuditChainsIntact } from "../audit/event-chain.ts";
import { NOTIFY_WRITER, renderNotification, sendNotification } from "../audit/notify.ts";
import { notifyPeople, weeklySummary, type PersonalNotice } from "../audit/people-notify.ts";
import { aggregateOf } from "../floor/portfolio.ts";
import { defaultRecovery } from "./halt-codes.ts";
import { ACP_AGENTS, AcpClient, claudeCodeAcpCommand, nativeAcpCommand } from "../harness/acp-client.ts";
import { CodexAppServerClient } from "../harness/codex-client.ts";
import { NoneHarnessClient } from "../harness/none-client.ts";
import type { ReadOnlyAgent } from "../services/agent-draft.ts";
import type { HarnessClient } from "../harness/harness-client.ts";
import type { FactoryExecPolicy } from "../harness/permission-tier.ts";
import type { RunDelta } from "../memory/learn.ts";
import { recordLearning } from "../memory/record-learning.ts";
import { budgetLimitsFromConfig, foldBudgetLedgers, runLimitWords } from "../runtime/budget.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import { intake, INTAKE_WRITER, trackerSourceKey } from "../services/intake.ts";
import { buildStatusRecord, TrackerWriteBackError, writeBack } from "../services/writeback.ts";
import { askOnTicket } from "../services/ask-on-ticket.ts";
import { takeTicketAnswers } from "../services/ticket-answers.ts";
import { factoryAccount, needsFactoryAccount } from "../services/backlog.ts";
import { questionCategoryTitle } from "./question-category.ts";
import type { Question } from "../types/generated/events/unit-halted.ts";
import { syncTrackerStatus, type StatusMap, type TrackedState } from "../services/tracker-status.ts";
import type { AgentId, CertificateVerdict } from "../types/generated/vocabulary.ts";
import { dispatchFrontier, errorMessage, failureModeOf, SCHEDULER_WRITER } from "./dispatch.ts";
import { startPhase } from "./phase-timing.ts";
import { KanbanMdTracker } from "./kanban-tracker.ts";
import { FACTORY_QUEUE_PATH, PLAN_CONFIRMED_LABEL, PLAN_LABEL, queuedIds, queueWorkflow, WithFactoryQueue } from "./factory-queue.ts";
import { createEpic, productPlanSink, type ProductPlanSink } from "./plan-sink.ts";
import { describedIn, planningStandardWork } from "../services/product-plan.ts";
import { ShellTrackerAdapter } from "./shell-tracker.ts";
import { selectDispatchable, type TrackerConfig } from "./poll.ts";
import { LinkedSpecError, promptLessons, writeAttemptPrompt } from "./prompt.ts";
import { ticketReferences, evidenceSection, fetchTicketEvidence, repositoryOf } from "./ticket-evidence.ts";
import { runUnitUntilMerged, type RunUntilMergedOutcome } from "./run-until-merged.ts";
import { checksUnrun } from "./checks-unrun.ts";
import { documentsHolding } from "./documents-pending.ts";
import { eventsPath, RunRegistry } from "./run-registry.ts";
import { giveBackUnit } from "./recovery.ts";
import { readEventLog } from "./event-log.ts";
import type { TrackerAdapter } from "./tracker.ts";
import { sanitizeWorkspaceKey } from "./workspace.ts";
import { runnerFor, runnerKindFor, RunnerUnsupportedError, serverSandbox, unitWorktreePath, type Runner, type RunnerFactory, type RunnerKind, type WorkspaceRef } from "../runtime/runner/runner.ts";
import { SHIPPED_RUNNERS } from "../runtime/runner/shipped.ts";
import { isolationOf } from "../runtime/runner/isolation.ts";
import { imageDigest } from "../runtime/runner/docker.ts";
import { certificateRecords, publishRecords } from "../certify/records.ts";
import { certifyUnit, combineSteps, concurrentSteps, holdoutGate, integrityGate, localGates, oncePerRevision, mergeCertifierPort, mergeEvidencePort, reusingCheckedRevision, unitSubject, VERIFIER_WRITER, type Certification, type UnitCiContext, type UnitVerificationContext } from "./verify.ts";
import { feedbackFiles } from "./feedback-files.ts";
import { execFileSync } from "node:child_process";
import { ciGateIds, collectCiEvidence, DEFAULT_CI_MAX_POLLS, DEFAULT_CI_POLL_INTERVAL_MS, type CiEvidence } from "./ci-evidence.ts";
import { notTriggered } from "../evidence/ci-path-filter.ts";
import { describeFailedRuns } from "../evidence/ci-ingest.ts";
import { failingOnBase } from "./ci-baseline.ts";
import { rebaseContinued } from "./rebase-continued.ts";
import { linkWaitingOnFixes } from "../services/file-fix.ts";
import { allExcepted, exceptionsInForce, type InForce } from "../certify/exception.ts";
import { grantedExceptions, watchExceptedMerge } from "./excepted-merge.ts";
import { pullRequestState } from "./pull-request-state.ts";
import { conflictResolver } from "./conflict-resolution.ts";
import { syncBaseWithHost } from "./base-sync.ts";
import { asksToRemove, removalsPath } from "./test-removals.ts";
import { lessonPath, readLesson, type LessonRead } from "../memory/builder-lesson.ts";
import { inspectorBrief, NARRATIVE_FILE } from "../services/narrative.ts";
import { gitTreeView } from "../services/repo-survey.ts";
import { publishLessons, seedLessons } from "../services/lessons-publish.ts";
import { limitedAgents, limitUntil, markLimited } from "../routing/agent-limits.ts";
import { accountExhausted, messageFailureKind, signinDetail } from "../harness/agent-failure.ts";
import { onServer, readCredentials } from "../secrets/credential-store.ts";
import { sessionCredentials, teamCredentialRefusal } from "../harness/agent-credentials.ts";
import { enforceCredentialLimits } from "../services/agent-credentials.ts";
import { secretsFor } from "../services/project-secrets.ts";
import { agentReadinessHere } from "../services/settings.ts";
import type { LineSlots } from "./slots.ts";
import { acquireServerSlot } from "../server/server-slots.ts";
import { LineAdmission } from "./admission.ts";
import { dockerServices } from "../runtime/runner/services.ts";
import { startBuilderServices } from "./builder-services.ts";
import { changedPaths, namedPaths, overlapWaits, pathIndex, trackedAt, type Overlap } from "./footprint.ts";
import type { UnitSummary } from "../types/generated/factory-state.ts";
import { dockerChecks, type CheckContainer } from "../runtime/runner/docker.ts";
import { auditTraceability, predictedFilesOf, ticketText, unitCriteriaFor, writeTicketText, writeTraceabilityReport } from "./traceability.ts";
import { ticketAsPrompted } from "./ticket-as-prompted.ts";
import { draftedCriteriaDigest, holdoutCommands, holdoutCommandsDeclared, INSPECTION_AGENT_LIMIT, keptInspection, proofsDigest, removeHoldoutCopies, revealedProofs, runInspection, type Inspection, type Objection, type ReviewOutcome } from "./inspection.ts";
import { isHoldoutGate } from "./proof-methods.ts";
import type { LoadedPack } from "../packs/load.ts";
import { detectHoldoutRunners } from "./holdout-runners.ts";
import { firstChangeCiCheck, onNewProject } from "./first-change.ts";
import { route } from "../routing/route.ts";
import type { Writer } from "./state-machine.ts";
import { computeTelemetry, telemetryWindow, type agentSpend } from "../routing/telemetry.ts";
import { resolveContextProviders, type ContextProvider } from "../harness/context-providers.ts";
import { standardWorkFor } from "../packs/standard-work.ts";
import { askReadOnly, readOnlySession } from "../services/agent-draft.ts";
import { extensions } from "../extension/registry.ts";
import type { AskReadOnly } from "../extension/extension.ts";
import { dockerSessionSandbox } from "../runtime/runner/docker.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import { publishCheckRun } from "../certify/publish.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import { processMergeCandidate, type MergeQueueOutcome } from "./merge-queue.ts";
import { decomposeTicket, DecompositionRejectedError, kanbanChildSink, planNotes, TrackerWriteError, trackerChildSink, validateUnitPlan } from "./decompose.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";
import type { PayloadUnitDecomposed } from "../types/generated/events/unit-decomposed.ts";
import type { PayloadUnitWaiting } from "../types/generated/events/unit-waiting.ts";
import { loadWorkflow, TemplateParseError, TemplateRenderError, type Issue, type WorkflowDefinition } from "./workflow.ts";
import { cpSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { currentEnvironment, environmentFingerprint } from "../evidence/binding.ts";
import { resumeStalledOnce } from "../services/control.ts";
import { recordOperatorAction } from "../floor/audit.ts";

// Symphony SPEC.md §5.3.1 tracker defaults, used when WORKFLOW.md front matter omits them.
const DEFAULT_ACTIVE_STATES = ["Todo", "In Progress"];
const DEFAULT_TERMINAL_STATES = ["Done", "Closed", "Cancelled", "Canceled", "Duplicate"];
const DEFAULT_KANBAN_PATH = "kanban.md";
// `git checkout -B` in a fresh worktree; local-only, 30s bounds a cold large repo.
const GIT_TIMEOUT_MS = 30_000;
// Who approves criteria drafted in the loop: the factory, as it approves those drafted before a ticket is taken in.
const DRAFT_APPROVER = { id: "terafactory", roles: [] } as const;
// Reviews of the inspector's proofs per pass: each new objection is heard; this only bounds a loop of objections the ticket's budget has not stopped.
const MAX_PROOF_REVIEWS = 6;
// Fetching the base from the git host before the merge queue rebases; a network call, so longer than local git.
const FETCH_TIMEOUT_MS = 120_000;

export class OrchestratorConfigError extends Error {
  readonly failureMode = "input_invalid";
  constructor(detail: string) {
    super(detail);
    this.name = "OrchestratorConfigError";
  }
}

export type UnitResult =
  | { readonly identifier: string; readonly runId: string; readonly kind: "verifying"; readonly attempts: number; readonly certification: Certification | { readonly kind: "skipped"; readonly failure_mode: string; readonly detail: string }; readonly merged?: string }
  /** `machine`: the stop was where it ran, not in the change, so its lesson is never promoted (ADR-082 D3). */
  | { readonly identifier: string; readonly runId: string; readonly kind: "halted"; readonly reason: string; readonly detail: string; readonly machine?: true }
  | { readonly identifier: string; readonly runId: string; readonly kind: "skipped"; readonly state: string }
  /** Split into child tickets; the parent unit is superseded by them. */
  | { readonly identifier: string; readonly runId: string; readonly kind: "decomposed"; readonly children: readonly string[] }
  /** A product plan that found no software to build in its description (ADR-109); the unit is superseded with nothing planned. */
  | { readonly identifier: string; readonly runId: string; readonly kind: "triaged"; readonly reading: "research" | "unclear" }
  /** Merged by a person past a baseline exception (ADR-069 D6); the unit is superseded, never certified. */
  | { readonly identifier: string; readonly runId: string; readonly kind: "merged_with_exception"; readonly mergedBy: string | null; readonly gates: readonly string[] };

export interface RunOnceSummary {
  readonly dispatched: readonly UnitResult[];
  /** Not taken in this pass: a ticket each is blocked by is not done yet (Symphony §8.2). */
  readonly waiting: readonly { readonly identifier: string; readonly blockedBy: readonly string[] }[];
  /** Tickets whose status could not be written back (the unit's own outcome is unaffected). */
  readonly writebackErrors: readonly { readonly identifier: string; readonly message: string }[];
  /** Terminal outcomes whose learn step failed; each is also a learn.failed event on the unit. */
  readonly learnFailures: readonly LearnFailure[];
  /** HALT notifications the notify adapter could not deliver; each is also a notify.failed event. */
  readonly notifyFailures: readonly { readonly identifier: string; readonly reason: string }[];
  /** Pull requests this pass found merged or closed outside the factory. */
  readonly outside: readonly OutsideOutcome[];
}

/** A unit's pull request found merged, or closed unmerged, by someone other than the factory. */
export type OutsideOutcome =
  | { readonly identifier: string; readonly kind: "merged"; readonly mergedBy: string | null; readonly certified: boolean }
  | { readonly identifier: string; readonly kind: "closed"; readonly prNumber: number };

export interface RunOnceOptions {
  readonly repoRoot: string;
  /** Each agent's spend this month where the runs under repoRoot are not all of it: the platform's organization. */
  readonly agentSpend?: typeof agentSpend;
  readonly terafactoryRoot?: string;
  /** Replaces the configured agent client — for tests and seeded-failure fixtures only. */
  readonly harness?: HarnessClient;
  /** A client per agent in place of the configured ones, e.g. the routing benchmark's scripted agents. */
  readonly agents?: Readonly<Partial<Record<string, HarnessClient>>>;
  /** Whether an agent can take a handed-over ticket; the server's own check by default (in its image, a credential saved). */
  readonly readiness?: (agent: string) => boolean;
  /** The project's agent, read-only, to draft a kept compliance document's update for a change (ADR-099 D5); absent, terafactory's own change record alone. */
  readonly documentAgent?: (repoRoot: string) => Promise<ReadOnlyAgent | undefined>;
  /** The inspector's client, or one built on the inspector's live activity, so a test can report tool calls as an agent would. */
  readonly inspectorHarness?: HarnessClient | ((live: LiveUnits) => HarnessClient);
  /** The runners in place of the shipped ones — for tests only, to see what the loop asks of a runner and when. */
  readonly runners?: Readonly<Partial<Record<RunnerKind, RunnerFactory>>>;
  readonly env?: NodeJS.ProcessEnv;
  /** The line's record of units in flight, shared by overlapping passes; a pass of its own when absent (`--once`). */
  readonly admission?: LineAdmission;
  /** Told once this pass has taken its tickets, so the line may poll again while they run. */
  readonly onAdmitted?: () => void;
}

function stringList(value: unknown, fallback: readonly string[], field: string): readonly string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) throw new OrchestratorConfigError(`WORKFLOW.md tracker.${field} must be a list of strings`);
  return value as string[];
}

const DECOMPOSITION_WRITER = { kind: "system", component: "decomposition" } as const;
const DONE_STATES: ReadonlySet<string> = new Set(["certified", "releasing", "released"]);
// The events that say a unit's work reached the default branch: the factory's merge queue, a person past an exception, or anyone outside the factory.
const MERGED_EVENTS: ReadonlySet<string> = new Set(["merge.merged", "unit.merged_with_exception", "unit.merged"]);
const MERGED_OUTSIDE: ReadonlySet<string> = new Set(["unit.merged_with_exception", "unit.merged"]);
// The units whose pull request may have been merged or closed outside the factory: started, not ended, and not being worked by this pass.
const WATCHED_STATES: ReadonlySet<string> = new Set(["verifying", "certified", "halted"]);
export const MERGE_WATCH_WRITER: Writer = { kind: "system", component: "merge_watch" };
// Past the resolution attempt's own time limit, room for it to stop its session and restore the branch before the queue gives up on it.
const RESOLUTION_GRACE_MS = 60_000;
// How much of an agent's limit message is kept with the limit: enough to read why.
const LIMIT_REASON_MAX = 300;

// The merge step in progress per repository: each unit's waits for the one before it.
const mergeTurns = new Map<string, Promise<void>>();
// Publishing lessons per repository: overlapping passes never write AGENTS.memory.md's branch at once.
const lessonTurns = new Map<string, Promise<void>>();

/** Runs `step` once every step this process started earlier on `turns` for `repoRoot` has ended. */
async function oneAtATime<T>(turns: Map<string, Promise<void>>, repoRoot: string, step: () => Promise<T>): Promise<T> {
  const before = turns.get(repoRoot) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const turn = before.then(() => mine);
  turns.set(repoRoot, turn);
  await before;
  try {
    return await step();
  } finally {
    release();
    if (turns.get(repoRoot) === turn) turns.delete(repoRoot);
  }
}

// States in which a ticket's branch is still changing the code: a halted one holds nothing.
const AT_WORK: ReadonlySet<string> = new Set(["planned", "building", "verifying"]);
const NOT_STARTED: ReadonlySet<string> = new Set(["queued"]);
// An overlap's card names this many shared paths.
const MAX_OVERLAP_PATHS = 5;

/** The ready tickets that wait for one at work, or ready before them, that changes the same code (ADR-094). */
function ticketOverlaps(repoRoot: string, base: string, ready: readonly Issue[], units: Readonly<Record<string, UnitSummary>>): Map<string, Overlap> {
  const atWork = Object.entries(units).filter(([, u]) => AT_WORK.has(u.state));
  if (ready.length + atWork.length < 2) return new Map();
  const local = trackedAt(repoRoot, base);
  const tree = pathIndex(local.length > 0 ? local : trackedAt(repoRoot, `origin/${base}`));
  const working = new Set(atWork.map(([id]) => id));
  return overlapWaits(
    // Only a ticket not started yet is ordered: one done or stopped is skipped by the pass and holds nothing.
    ready.filter((i) => !working.has(i.identifier) && NOT_STARTED.has(units[i.identifier]?.state ?? "queued")).map((i) => ({ id: i.identifier, paths: namedPaths(`${i.title}\n${i.description ?? ""}`, tree), removes: asksToRemove(i.title) })),
    atWork.map(([id, u]) => ({ id, paths: [...new Set([...namedPaths(ticketText(join(runtimeDir(repoRoot), "runs", u.run_id), id), tree), ...changedPaths(unitWorktreePath(repoRoot, id), base)])] })),
  );
}

/**
 * Blockers of `issue` that are neither certified on this floor nor in a terminal tracker state, by name or by its
 * tracker's category; a blocker that is the paired project's ticket (the other side of a pair) is done
 * when that project certified or merged it.
 */
function blockersNotDone(consumerRoot: string, issue: Issue, terminalStates: readonly string[], paired: readonly string[] = []): string[] {
  if (issue.blocked_by.length === 0) return [];
  const doneIn = (root: string): ((key: string) => boolean) => {
    const events = loadFactoryEvents(root);
    const units = projectFactoryState(events, { now: new Date() }).units;
    // Work merged outside the factory is on the default branch, certified or not.
    const merged = new Set(events.filter((e) => MERGED_OUTSIDE.has(e.type)).map((e) => e.unit_id));
    return (key) => DONE_STATES.has(units[key]?.state ?? "") || merged.has(key);
  };
  const done = [doneIn(consumerRoot), ...paired.map(doneIn)];
  const terminal = new Set(terminalStates.map((s) => s.toLowerCase()));
  return issue.blocked_by
    .filter((b) => {
      const key = b.identifier ?? b.id;
      return !(key && done.some((d) => d(key))) && !(b.state && terminal.has(b.state.toLowerCase())) && b.done !== true;
    })
    .map((b) => b.identifier ?? b.id ?? "unknown");
}

/**
 * The tickets of `issues` whose blockers are not done yet, each with the blockers it waits on: the pass dispatches
 * none of them, and the platform's poll queues none, since each such job held a build slot only to answer waiting
 *.
 */
export function waitingOnBlockers(repoRoot: string, config: LoadedConfig, issues: readonly Issue[], terminalStates: readonly string[]): ReadonlyMap<string, readonly string[]> {
  // A paired project's other side, where a story's blocker may have been worked.
  const paired = extensions.pairedRoots(repoRoot, config);
  // A unit granted an exception goes on without its check's fix, which it was linked to wait on (ADR-069).
  const excepted = fixesGrantedPast(repoRoot);
  const waiting = new Map<string, readonly string[]>();
  for (const issue of issues) {
    const blockedBy = blockersNotDone(repoRoot, issue, terminalStates, paired).filter((b) => !excepted.get(issue.identifier)?.has(b));
    if (blockedBy.length > 0) waiting.set(issue.identifier, blockedBy);
  }
  return waiting;
}

// The unit states, and `merged`: work that reached the default branch, by the factory or anyone else.
const UNIT_STATES: ReadonlySet<string> = new Set(["queued", "planned", "building", "verifying", "certified", "releasing", "released", "halted", "superseded", "merged"]);

/**
 * WORKFLOW.md `tracker.status_map`: unit state → the tracker status the ticket
 * should show. Without one, a merged ticket moves to the first
 * terminal state, so a finished issue does not stay open.
 */
export function statusMapFrom(workflow: WorkflowDefinition): StatusMap {
  const raw = (workflow.config.tracker ?? {})["status_map"];
  if (raw === undefined) {
    const done = trackerConfigFrom(workflow).terminal_states[0];
    return done ? { merged: done } : {};
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new OrchestratorConfigError("WORKFLOW.md tracker.status_map must map unit states to tracker statuses");
  for (const [state, status] of Object.entries(raw)) {
    if (!UNIT_STATES.has(state)) throw new OrchestratorConfigError(`WORKFLOW.md tracker.status_map: ${state} is not a unit state (${[...UNIT_STATES].join(", ")})`);
    if (typeof status !== "string" || status.trim() === "") throw new OrchestratorConfigError(`WORKFLOW.md tracker.status_map.${state} must be a status name`);
  }
  return raw as StatusMap;
}

function kanbanPathOf(workflow: WorkflowDefinition): string {
  const path = (workflow.config.tracker ?? {})["path"];
  return typeof path === "string" ? path : "kanban.md";
}

/** WORKFLOW.md `tracker.backlog_states`: the tickets the floor offers for intake; none by default. */
export function backlogStatesFrom(workflow: WorkflowDefinition): readonly string[] {
  return stringList((workflow.config.tracker ?? {})["backlog_states"], [], "backlog_states");
}

export function trackerConfigFrom(workflow: WorkflowDefinition): TrackerConfig {
  const t = workflow.config.tracker ?? {};
  return {
    active_states: stringList(t["active_states"], DEFAULT_ACTIVE_STATES, "active_states"),
    terminal_states: stringList(t["terminal_states"], DEFAULT_TERMINAL_STATES, "terminal_states"),
    required_labels: stringList(t["required_labels"], [], "required_labels"),
  };
}

const PROJECT_KEYED_TRACKERS: ReadonlySet<string> = new Set(["jira", "linear"]);
// A tracker's project key, as Connections accepts it; a key that is not one (the project name fallback) scopes nothing.
const PROJECT_KEY = /^[A-Z][A-Z0-9_]*$/;

/**
 * The tracker the pass reads: kanban.md for the account-free `tracker: none`
 * (design §4: `kanban-md (none)`), otherwise the tickets assigned to
 * `factory.assignee`, or carrying the factory's label on GitHub (ADR-100),
 * through `tera_tracker_list_assigned` (FR-INTAKE-02).
 */
export function trackerFor(config: LoadedConfig, workflow: WorkflowDefinition, repoRoot: string, env?: NodeJS.ProcessEnv, terafactoryRootOverride?: string): { adapter: TrackerAdapter; kind: string } {
  if (config.project.tracker === "none") {
    const path = workflow.config.tracker?.["path"];
    return { adapter: new KanbanMdTracker(join(repoRoot, typeof path === "string" ? path : DEFAULT_KANBAN_PATH)), kind: "kanban" };
  }
  const assignee = factoryAccount(config) ?? "";
  if (assignee === "" && needsFactoryAccount(config.project.tracker)) throw new OrchestratorConfigError(`tracker "${config.project.tracker}" needs factory.assignee — the tracker account whose assigned tickets are intake`);
  // Jira and Linear keys scope the account's tickets to this project; GitHub issues are already one repository's.
  const projectKey = PROJECT_KEYED_TRACKERS.has(config.project.tracker) && PROJECT_KEY.test(config.project.tracker_key) ? config.project.tracker_key : undefined;
  // GitHub issues have no workflow states, so an open assigned one is in the workflow's active state; its own "open" matches no configured one.
  const activeState = config.project.tracker === "github" ? trackerConfigFrom(workflow).active_states[0] : undefined;
  return { adapter: new ShellTrackerAdapter({ impl: config.project.tracker, assignee, ...(projectKey ? { projectKey } : {}), ...(activeState ? { activeState } : {}), repoRoot, ...(env !== undefined ? { env } : {}), ...(terafactoryRootOverride !== undefined ? { terafactoryRoot: terafactoryRootOverride } : {}) }), kind: config.project.tracker };
}

/**
 * The agent command for `harness` from WORKFLOW.md: `agent.commands.<harness>`,
 * else the agent's own ACP entry point when its CLI serves one (opencode, kimi),
 * else `agent.command`, else undefined (the client's default). One WORKFLOW.md
 * then serves several agents and switching is `factory.harness` alone.
 */
export function agentCommand(workflow: WorkflowDefinition, harness: string): unknown {
  const commands = workflow.config.agent?.["commands"];
  if (commands !== undefined && (typeof commands !== "object" || commands === null || Array.isArray(commands))) {
    throw new OrchestratorConfigError("WORKFLOW.md agent.commands must map an agent (codex, claude-code, ...) to its command");
  }
  // Claude Code's adapter version is terafactory's, so a project's own pin never leaves it on last month's models.
  return (commands as Record<string, unknown> | undefined)?.[harness] ?? nativeAcpCommand(harness) ?? workflow.config.agent?.["command"] ?? (harness === "claude-code" ? claudeCodeAcpCommand() : undefined);
}

/** Units whose agent is at work in this pass: where their live activity goes and their hook target. */
export type LiveUnits = Map<string, { readonly recorder: ActivityRecorder; readonly env: Readonly<Record<string, string>>; readonly launch: (command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>) => string; /** The session's agent runs inside a sandbox the runner enforces, at full strength (ADR-092). */ readonly sandboxed?: boolean; /** Providers this unit's session gets beyond the pass's own: an extension's graph. */ readonly contextProviders?: readonly ContextProvider[] }>;

/** The branch a unit is built on, where certified work waits when factory.auto_merge is off. */
export function unitBranch(unitId: string): string {
  return `tera/${sanitizeWorkspaceKey(unitId)}`;
}

/** The builder: the configured station, else the implicit one `factory.harness` fills (ADR-065). */
export function builderStation(config: LoadedConfig): Station {
  return config.factory.stations.find((s) => s.role === "builder") ?? { id: "builder", role: "builder", harness: config.factory.harness, skill: null, autonomy: config.factory.autonomy, allowed_commands: config.factory.allowed_commands, write_scope: ["."], output: "change", test_command: null };
}

/** The builder station for a routing candidate: its agent, and the model and effort it names over the builder's own. */
export function candidateStation(builder: Station, id: string): Station {
  const c = parseCandidate(id);
  const model = { ...builder.model, ...c.model };
  return { ...builder, harness: c.agent, ...(Object.keys(model).length > 0 ? { model } : {}) };
}

/**
 * `station` run by `agent` instead of its own at a usage limit: a
 * model the station names is its own agent's, so the one it is handed to runs
 * its own (factory.models) at the station's effort (QA 2026-10-15).
 */
export function handedTo(station: Station, agent: string): Station {
  if (station.harness === agent || !station.model?.model) return { ...station, harness: agent as Station["harness"] };
  const { model: asked, ...rest } = station;
  return { ...rest, harness: agent as Station["harness"], ...(asked.reasoning_effort ? { model: { reasoning_effort: asked.reasoning_effort } } : {}) };
}

/**
 * The agent client for a station (design §11.1), the builder by default: its
 * harness, permission tier and allowlist come from the station, the agent
 * command from WORKFLOW.md (agentCommand).
 */
export function harnessFor(
  config: LoadedConfig, workflow: WorkflowDefinition, consumerRoot: string, live?: LiveUnits, station: Station = builderStation(config),
  contextProviders: readonly ContextProvider[] = resolveContextProviders(config.context.providers).available,
  /** "list" only reads the agent's models, which must work before one is chosen. */
  purpose: "work" | "list" = "work",
): HarnessClient {
  const harness = station.harness;
  const policy: FactoryExecPolicy = { autonomy: station.autonomy, allowedCommands: station.allowed_commands };
  // Every client feeds the unit's live activity and gives its agent the unit's hook target.
  const feeds = { station: station.id, contextProviders, ...(live ? { onActivity: (unitId: string, line: string) => live.get(unitId)?.recorder.push(line), hookEnv: (unitId: string) => live.get(unitId)?.env ?? {}, launch: (unitId: string, command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>) => live.get(unitId)?.launch(command, envNames, secrets) ?? command, sandboxed: (unitId: string) => live.get(unitId)?.sandboxed === true, unitContextProviders: (unitId: string) => live.get(unitId)?.contextProviders ?? [] } : {}) };
  const command = agentCommand(workflow, harness);
  const readTimeout = workflow.config.agent?.["read_timeout_ms"];
  if (readTimeout !== undefined && (typeof readTimeout !== "number" || !Number.isInteger(readTimeout) || readTimeout <= 0)) {
    throw new OrchestratorConfigError("WORKFLOW.md agent.read_timeout_ms must be a positive integer (milliseconds)");
  }
  // SPEC.md §10.6: read timeout for handshake replies (an agent started through npx needs longer); the turn is bounded by factory.timeout_minutes.
  const timeouts = { ...(readTimeout !== undefined ? { readTimeoutMs: readTimeout } : {}), turnTimeoutMs: config.factory.timeout_minutes * 60_000 };
  if (harness === "none") return new NoneHarnessClient();
  // The model and effort policy asks this station's agent for, set on every session.
  let asked = modelFor(config, station, harness);
  // On a server the agent bills the company's key: never the vendor's own default, which is often its dearest model.
  // A project that named none runs on a balanced one chosen for it, shown on Settings to change (ADR-095).
  if (purpose === "work" && onServer() && !asked?.model?.trim()) {
    const chosen = defaultModelFor(harness, cachedCatalogs(consumerRoot)[harness]?.catalog);
    if (chosen) {
      asked = { ...chosen, ...(asked?.reasoning_effort ? { reasoning_effort: asked.reasoning_effort } : {}) };
      process.stderr.write(`${JSON.stringify({ event: "model.defaulted", agent: harness, station: station.id, model: asked.model })}\n`);
    }
  }
  if (purpose === "work" && onServer() && !asked?.model?.trim()) throw new OrchestratorConfigError(`${harness} has no model chosen: on a server every agent runs on a model named in Settings (factory.models.${harness}.model), never the vendor's own default`);
  const model = asked ? { model: asked } : {};
  // The agent's own saved credential, and no other agent's, in every session.
  const saved = readCredentials(consumerRoot).credentials[harness];
  const refusal = teamCredentialRefusal(harness, saved !== undefined, process.env);
  if (refusal) throw new OrchestratorConfigError(refusal);
  // The agent's own credential, and the project's secrets policy names for sessions.
  const own = saved ? sessionCredentials(harness, saved, runtimeDir(consumerRoot)) : undefined;
  const sessionSecrets = secretsFor(consumerRoot, config.factory.session_secrets);
  const credentials = own || Object.keys(sessionSecrets).length > 0
    ? { credentials: { set: { ...(own?.set ?? {}), ...sessionSecrets }, unset: own?.unset ?? [], codexOverrides: own?.codexOverrides ?? [] } }
    : {};
  if (harness === "codex") return new CodexAppServerClient({ policy, consumerRoot, ...timeouts, ...feeds, ...model, ...credentials, ...(typeof command === "string" ? { command } : {}) });
  if (ACP_AGENTS.has(harness)) {
    if (typeof command !== "string" || command.length === 0) throw new OrchestratorConfigError(`station ${station.id}'s harness ${harness} needs WORKFLOW.md agent.commands.${harness} (the agent's ACP entry point)`);
    return new AcpClient({ command, agent: harness as AgentId, policy, consumerRoot, ...timeouts, ...feeds, ...model, ...credentials });
  }
  throw new OrchestratorConfigError(`station ${station.id}'s harness "${harness}" names no agent client; harness: auto is routed per unit (routing.candidates)`);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The WORKFLOW.md the attempt ran under, as its bytes on the checkout: null when there is none. */
function workflowDigest(repoRoot: string): string | null {
  const path = managedFilePath(repoRoot, "WORKFLOW.md");
  return existsSync(path) ? `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}` : null;
}

/** sha256 over the factory policy block — until W2's trusted policy resolver lands, the digest the attempt is bound to. */
export function policyDigestOf(config: LoadedConfig): string {
  return `sha256:${createHash("sha256").update(canonicalJson(config.factory)).digest("hex")}`;
}

/** Who records a harness: auto choice. */
const ROUTER_WRITER: Writer = { kind: "system", component: "router" };

/**
 * Follows the pull requests the factory opened that someone else merged or
 * closed: the repository's own automation or a person. Run at the
 * start of every pass, over every unit whatever its ticket's tracker status,
 * so tickets it blocks are released on the same pass. A merge with a
 * CERTIFIED certificate keeps the unit certified; one without ends it
 * superseded, never read as certified. Either way the ticket follows
 * (`status_map.merged`), the learn step runs, and a merge without a
 * certificate is notified. A pull request closed unmerged halts a unit still
 * waiting on it `pr_closed`. A host that cannot be read is asked next pass.
 */
// Who ends a unit taken in from another project; the tracker is never written to for it.
const INTAKE_GUARD_WRITER: Writer = { kind: "system", component: "intake_guard" };

/**
 * Ends each stopped unit whose ticket is not this project's: taken
 * in before intake asked for the project's own key, from a tracker account
 * another project shares. It is given back by terafactory, with the reason,
 * and ends superseded; its ticket belongs to the other project, so neither
 * the tracker nor its pull request is touched. Returns the units ended.
 */
export function endForeignUnits(repoRoot: string, config: LoadedConfig): string[] {
  const key = PROJECT_KEYED_TRACKERS.has(config.project.tracker) && PROJECT_KEY.test(config.project.tracker_key) ? config.project.tracker_key : undefined;
  if (!key) return [];
  const state = projectFactoryState(loadFactoryEvents(repoRoot), { now: new Date() });
  const ended: string[] = [];
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (unit.state !== "halted" || unitId.startsWith(`${key}-`) || !/^[A-Z][A-Z0-9_]*-\d+$/.test(unitId)) continue;
    const runDir = join(runtimeDir(repoRoot), "runs", unit.run_id);
    const registry = RunRegistry.resume(runDir);
    giveBackUnit(registry, unitId, INTAKE_GUARD_WRITER, `${unitId} is not a ${key} ticket: it was taken in from another project sharing this tracker account, and ended here without changing that project's ticket`);
    const open = Object.values(projectFactoryState(loadFactoryEvents(repoRoot), { now: new Date() }).units).filter((u) => u.run_id === unit.run_id && u.state !== "superseded" && u.state !== "released");
    if (open.length === 0 && registry.run.status === "in_progress") registry.endRun("superseded", INTAKE_GUARD_WRITER);
    ended.push(unitId);
  }
  return ended;
}

async function followOutsideMerges(opts: RunOnceOptions, config: LoadedConfig, workflow: WorkflowDefinition, trackerKind: string, writebackErrors: { identifier: string; message: string }[], learnFailures: LearnFailure[], notifyFailures: { identifier: string; reason: string }[], inFlight: LineAdmission): Promise<OutsideOutcome[]> {
  const repoRoot = opts.repoRoot;
  const state = projectFactoryState(loadFactoryEvents(repoRoot), { now: new Date() });
  const outcomes: OutsideOutcome[] = [];
  const extra = { ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) };
  for (const [unitId, unit] of Object.entries(state.units)) {
    // A unit another pass is working is that pass's to follow: its own merge would read as one from outside.
    if (!WATCHED_STATES.has(unit.state) || inFlight.has(unitId)) continue;
    const runDir = join(runtimeDir(repoRoot), "runs", unit.run_id);
    if (!existsSync(eventsPath(runDir))) continue;
    const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
    // Already merged, or a person's merge past an exception, which its own watch follows (ADR-069 D6).
    if (events.some((e) => MERGED_EVENTS.has(e.type)) || grantedExceptions(runDir, unitId).length > 0) continue;
    const pr = await pullRequestState({ consumerRoot: repoRoot, runDir, unitId, gitHost: config.project.git_host, defaultBase: config.project.default_base, ...extra });
    if (pr.kind === "closed" && unit.state !== "halted") {
      const registry = RunRegistry.resume(runDir);
      const detail = `pull request #${pr.prNumber} was closed without merging`;
      haltUnit(repoRoot, registry, unitId, "pr_closed", detail);
      outcomes.push({ identifier: unitId, kind: "closed", prNumber: pr.prNumber });
      await notifyOutside(opts, config, registry, { kind: "halt", runId: unit.run_id, traceId: registry.runTraceId, unitId, failureMode: "pr_closed", detail }, notifyFailures);
      continue;
    }
    if (pr.kind !== "merged") continue;
    const verdict = (events.filter((e) => e.type === "certify.decided").at(-1)?.payload as { verdict?: string } | undefined)?.verdict ?? null;
    const certified = unit.state === "certified" && verdict === "CERTIFIED";
    const registry = RunRegistry.resume(runDir);
    registry.recordUnitEvent(unitId, "unit.merged", { merged_by: pr.mergedBy, merge_commit: pr.mergeCommit, ...(pr.prNumber !== undefined ? { pr_number: pr.prNumber } : {}), certified, verdict }, MERGE_WATCH_WRITER);
    if (!certified) {
      registry.transitionUnit(unitId, "superseded", MERGE_WATCH_WRITER);
      if (registry.run.status === "in_progress") registry.endRun("superseded", MERGE_WATCH_WRITER);
    }
    outcomes.push({ identifier: unitId, kind: "merged", mergedBy: pr.mergedBy, certified });
    try {
      const statusMap = statusMapFrom(workflow);
      const own = queuedIds(repoRoot).has(unitId);
      await syncTrackerStatus({ kind: own ? "kanban" : trackerKind, kanbanPath: own ? FACTORY_QUEUE_PATH : kanbanPathOf(workflow), issueKey: unitId, state: "merged", statusMap, repoRoot, ...extra });
    } catch (err) {
      if (!(err instanceof TrackerWriteBackError)) throw err;
      writebackErrors.push({ identifier: unitId, message: err.message });
    }
    const by = pr.mergedBy ? ` by ${pr.mergedBy}` : "";
    const failure = learn(repoRoot, unitId, certified
      ? { workflow: "unit", traceId: registry.runTraceId, date: new Date().toISOString().slice(0, 10), outcome: "PASS", notes: `${unitId}: certified, then merged${by} outside the factory's merge queue.` }
      : { workflow: "unit", traceId: registry.runTraceId, date: new Date().toISOString().slice(0, 10), outcome: "FAIL", failureMode: "merged_not_certified", notes: `${unitId}: merged${by} outside the factory without a CERTIFIED certificate (last verdict ${verdict ?? "none"}); never certified.` }, registry);
    if (failure) learnFailures.push(failure);
    if (!certified) await notifyOutside(opts, config, registry, { kind: "terminal", runId: unit.run_id, traceId: registry.runTraceId, unitId, terminalState: "merged without a certificate" }, notifyFailures);
  }
  return outcomes;
}

/**
 * What each person a unit's outcome concerns is told: a stop to
 * the leads (and, when it names a correction, to whoever asked for the
 * ticket); an account or connection refusal to Admins; a certified ticket to
 * whoever asked for it, to Reviewers while its pull request waits, and to QA;
 * a merged one to whoever asked for it.
 */
export function personalNotices(result: UnitResult, issue: Issue, config: LoadedConfig, question?: Question): PersonalNotice[] {
  const link = config.floor.public_url ? `${config.floor.public_url.replace(/\/+$/, "")}/units/${encodeURIComponent(issue.identifier)}` : undefined;
  const about = { unitId: issue.identifier, requester: issue.relationship?.requester ?? null, assignees: issue.relationship?.assignees ?? [], ...(link ? { link } : {}) };
  const title = `${issue.identifier}: ${issue.title}`;
  if (result.kind === "halted") {
    const notices: PersonalNotice[] = [{ ...about, event: "line_stopped", subject: `${issue.identifier} stopped: ${result.reason}`, lines: [title, `Stopped with ${result.reason}: \`${result.detail.replace(/`/g, "'").replace(/\n/g, " ").slice(0, 300)}\``] }];
    // A builder's questions are said as they were asked; any other correction as a clearer ticket.
    if (question) notices.push({ ...about, event: "ticket_needs_you", subject: `${issue.identifier} needs an answer: ${questionCategoryTitle(question.category)}`, lines: [title, ...question.questions.map((q, i) => `${i + 1}. ${q}`), "Answer it on the floor; the factory goes on with other tickets meanwhile."] });
    else if (defaultRecovery(result.reason).includes("correct_input")) notices.push({ ...about, event: "ticket_needs_you", subject: `${issue.identifier} needs a clearer ticket`, lines: [title, "The factory could not build it as written; add what it needs on the ticket or the floor."] });
    if (CONNECTION_HALTS.has(result.reason) || /git_host\.app_|credentials\./.test(result.detail)) notices.push({ ...about, event: "connection_failed", subject: `An account or connection failed on ${issue.identifier}`, lines: [title, `\`${result.reason}\`: check Connections.`] });
    return notices;
  }
  if (result.kind !== "verifying") return [];
  if (result.merged !== undefined) return [{ ...about, event: "ticket_done", subject: `${issue.identifier} is merged`, lines: [title, "Certified and merged."] }];
  if (result.certification.kind !== "decided" || result.certification.verdict !== "CERTIFIED") return [];
  return [
    { ...about, event: "ticket_done", subject: `${issue.identifier} is certified`, lines: [title, "Every required check passed; its certificate is signed."] },
    ...(config.factory.auto_merge ? [] : [{ ...about, event: "review_waiting" as const, subject: `${issue.identifier} waits for review`, lines: [title, "Its pull request is certified and open for review."] }]),
    { ...about, event: "ready_to_verify", subject: `${issue.identifier} is ready to verify`, lines: [title, "Its evidence and criteria are on its page."] },
  ];
}

// Halts that mean an account or a connection refused, not the work: Admins are told.
const CONNECTION_HALTS: ReadonlySet<string> = new Set(["agent_limit", "agent_signin"]);

/** The week's numbers for the Executives who chose them; a failure is logged, never thrown. */
async function sendWeeklySummary(opts: RunOnceOptions, config: LoadedConfig): Promise<void> {
  try {
    const now = new Date();
    const count = () => {
      const a = aggregateOf(loadFactoryEvents(opts.repoRoot), now);
      return { certified: a.certified_daily.slice(-7).reduce((sum, n) => sum + n, 0), costPerCertified: a.cost_per_certified_change_usd, stopped: a.stopped, escapes: a.escapes_7d };
    };
    const sent = await weeklySummary(opts.repoRoot, config.project.name, count, now, {
      ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(config.floor.public_url ? { floorUrl: config.floor.public_url } : {}),
    });
    for (const r of sent.filter((x) => !x.ok)) process.stderr.write(`${JSON.stringify({ event: "notify.weekly_failed", to: r.to, reason: r.reason })}\n`);
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ event: "notify.weekly_failed", detail: redactText(errorMessage(err)) })}\n`);
  }
}

/** Tells people about what the factory found merged or closed; one nobody could be told about is still on the floor. */
async function notifyOutside(opts: RunOnceOptions, config: LoadedConfig, registry: RunRegistry, notification: Parameters<typeof sendNotification>[0]["notification"], failures: { identifier: string; reason: string }[]): Promise<void> {
  const unitId = notification.unitId ?? "";
  try {
    const sent = await sendNotification({ repoRoot: opts.repoRoot, impl: config.project.notify, notification, registry, ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) });
    if (sent.kind === "failed") failures.push({ identifier: unitId, reason: sent.reason });
  } catch (err) {
    failures.push({ identifier: unitId, reason: redactText(errorMessage(err)) });
  }
}

/**
 * The agent a ticket goes to next when `exclude` are set aside: the
 * first in `factory.fallback` that is ready and not at its limit, preferring
 * one other than `avoid` (the other station's agent), so builder and
 * inspector stay different where they can. Null when none is left.
 */
/** The holdout commands the base revision implies (ADR-083); a base git cannot read gives none, and the inspector's prompt says so. */
function detectedRunners(repoRoot: string, base: string): StationTestCommand[] {
  try {
    return detectHoldoutRunners(repoRoot, base).flatMap((r) => (r.command ? [r.command] : []));
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ event: "inspection.runners_undetected", base, detail: redactText(errorMessage(err)) })}\n`);
    return [];
  }
}

// The agents handed a ticket on a server when none is named in policy: every one the product runs, those ready and not at their limit being the ones taken (ADR-095).
const DEFAULT_FALLBACK: readonly AgentId[] = ["claude-code", "codex", "opencode"];
/**
 * The agents a ticket may be handed to at a usage limit: the policy's, else on
 * a server every agent that is ready (each runs on the company's own key). On
 * a person's machine none is assumed: the agents there are signed in by hand
 * and a handover is something the policy asks for.
 */
const fallbackOf = (config: LoadedConfig): readonly AgentId[] => (config.factory.fallback.length > 0 ? config.factory.fallback : config.factory.harness !== "none" && onServer() ? DEFAULT_FALLBACK : []);

/** Whether `agent` has a model to run on here: off a server always; on one, named in Settings or a balanced default its catalog gives (ADR-095). */
function hasModelHere(config: LoadedConfig, agent: string, consumerRoot: string): boolean {
  return !onServer() || Boolean(modelFor(config, undefined, agent)?.model?.trim()) || defaultModelFor(agent, cachedCatalogs(consumerRoot)[agent]?.catalog) !== null;
}

function nextAgent(opts: RunOnceOptions, config: LoadedConfig, exclude: readonly string[], avoid: string | undefined, station: "builder" | "inspector" = "builder"): AgentId | null {
  const limited = limitedAgents(opts.repoRoot, new Date());
  // Ready as the server judges it, in its image with a credential saved: an agent's own sign-in probe fails on a worker, whose
  // sessions are given the company's key each, so only OpenCode, which has no probe, was ever found ready there (QA 2026-10-16).
  // Ready as the server judges it, and with a model it may run on here: one with none would only fail to start.
  const ready = fallbackOf(config).filter((a) => !exclude.includes(a) && !limited.has(a) && (opts.agents?.[a] !== undefined || ((opts.readiness ?? ((agent: string) => agentReadinessHere(opts.repoRoot, agent, opts.env ?? process.env).ready))(a) && hasModelHere(config, a, opts.repoRoot))));
  // With no order in policy, an inspector goes to another vendor's agent, else the builder's own in a separate session, and only
  // then to one that runs whichever model it was given: certification rests on its tests (QA 2026-10-15: every inspection after Codex's credit ran out went to OpenCode).
  if (station === "inspector" && config.factory.fallback.length === 0) {
    const builderVendor = avoid === undefined ? undefined : agentVendor(avoid);
    return ready.find((a) => agentVendor(a) !== undefined && agentVendor(a) !== builderVendor) ?? ready.find((a) => a === avoid) ?? ready[0] ?? null;
  }
  return ready.find((a) => a !== avoid) ?? ready[0] ?? null;
}

/** Each agent at its limit and when it is free, for a halt a person reads. */
function limitsText(repoRoot: string): string {
  return [...limitedAgents(repoRoot, new Date()).values()].map((l) => `${l.agent} until ${l.until}`).join(", ") || "none recorded";
}

/**
 * Sets `agent` aside until the time its message names, records it on the unit
 * with who takes over, and returns that agent. A limit newly hit is
 * told to people once: otherwise a spent account leaves every ticket on its
 * fallback with nobody knowing (QA, 2026-10-15).
 */
async function setAside(opts: RunOnceOptions, config: LoadedConfig, registry: RunRegistry, unitId: string, agent: string, station: "builder" | "inspector", message: string, avoid: string | undefined): Promise<AgentId | null> {
  const now = new Date();
  const exhausted = accountExhausted(message);
  const until = limitUntil(message, now, config.factory.limit_cooldown_minutes, exhausted).toISOString();
  const reason = redactText(message).slice(0, LIMIT_REASON_MAX);
  const known = limitedAgents(opts.repoRoot, now).has(agent);
  markLimited(opts.repoRoot, { agent, until, station, reason, ...(exhausted ? { exhausted } : {}) }, now);
  const next = nextAgent(opts, config, [agent], avoid, station);
  // The builder's attempt it cut short carries its number, so later passes do not count it against the ticket.
  const cutShort = station === "builder" ? registry.unit(unitId)?.attempts_count : undefined;
  registry.recordUnitEvent(unitId, "agent.limited", { agent, station, until, handed_to: next }, SCHEDULER_WRITER, cutShort);
  if (!known) {
    // Once per limit, bounded by the notify adapter's timeout; sendNotification never throws.
    const notification = { kind: "agent_limit", runId: registry.run.run_id, traceId: registry.runTraceId, unitId, agent, station, until, handedTo: next, exhausted, reason } as const;
    const shared = { ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) };
    await sendNotification({ repoRoot: opts.repoRoot, impl: config.project.notify, registry, notification, ...shared });
    // A spent or limited account is a credential failing: the admins hear it by their own channel too, so it reaches someone
    // where the project names no notify adapter (QA 2026-10-16: Codex's spent key was told to notify/none).
    const { subject, body } = renderNotification(notification);
    const link = config.floor.public_url ? `${config.floor.public_url.replace(/\/+$/, "")}/floor/connections` : undefined;
    for (const r of await notifyPeople(opts.repoRoot, { event: "connection_failed", subject, lines: body.split("\n"), ...(link ? { link } : {}) }, shared)) {
      registry.recordUnitEvent(unitId, r.ok ? "notify.sent" : "notify.failed", r.ok ? { notification: "person", adapter: "notify/person", subject, to: r.to } : { notification: "person", adapter: "notify/person", reason: r.reason ?? "adapter_error", to: r.to }, NOTIFY_WRITER);
    }
  }
  return next;
}

function haltUnit(repoRoot: string, registry: RunRegistry, unitId: string, reason: string, detail: string, gate?: string, firstChange = false, mergeHere = false, checksUnrun = false, documentsPending = false): void {
  writeHaltLogEntry(repoRoot, { failureMode: reason, traceId: registry.runTraceId, context: { run_id: registry.run.run_id, unit_id: unitId, detail } });
  // A typed HALT, not a bare state change: the unit then names the recovery the guardrails give its code.
  registry.recordHalt(unitId, { code: reason, ...(gate !== undefined ? { gate } : {}), ...(firstChange ? { firstChange } : {}), ...(mergeHere ? { mergeHere } : {}), ...(checksUnrun ? { checksUnrun } : {}), ...(documentsPending ? { documentsPending } : {}) }, SCHEDULER_WRITER);
}

interface DispatchContext {
  readonly opts: RunOnceOptions;
  readonly config: LoadedConfig;
  readonly workflow: WorkflowDefinition;
  readonly trackerKind: string;
  /** The project's own tracker and workflow, when the unit is the factory's queued work (ADR-104 §2): where a product plan's stories go. */
  readonly project?: { readonly trackerKind: string; readonly workflow: WorkflowDefinition };
  /** The agent client for an agent: the fixed one, or, under harness: auto, the routed agent's. */
  readonly clientFor: (agent: string) => HarnessClient;
  readonly policyDigest: string;
  /** The policy certification reads (FR-CERT-01), or why none could be resolved — then nothing is certified. */
  readonly trusted: TrustedPolicy | PolicyResolutionError;
  readonly verifierIdentity: string;
  readonly deliveryId: string;
  readonly writebackErrors: { identifier: string; message: string }[];
  /** Units at work in this pass. */
  readonly live: LiveUnits;
  /** The declared context providers: the ones sessions get, and the ones they lack. */
  readonly context: ReturnType<typeof resolveContextProviders>;
  /** The runners this loop provides, by kind; any other kind a ticket selects HALTs. */
  readonly runners?: Readonly<Partial<Record<RunnerKind, RunnerFactory>>>;
  /** The line's slots per station, agent and runner, shared by every ticket in the pass. */
  readonly slots: LineSlots;
  /** The inspector station and its agent client, when `factory.stations` declares one. */
  /** `live` carries each inspection's activity back to it, for its budget. */
  readonly inspector?: { readonly station: Station; readonly client: HarnessClient; readonly live: LiveUnits };
  /** A client for an agent a ticket is handed to when its own hits a usage limit, as builder or as inspector. */
  readonly fallbackClient: (agent: string, station: "builder" | "inspector") => HarnessClient;
}

async function writeStatus(ctx: DispatchContext, registry: RunRegistry, issue: Issue, extras: { haltCode?: string; branch?: string; prUrl?: string; report?: string; trackerState?: TrackedState }): Promise<void> {
  const { report, trackerState, ...facts } = extras;
  const record = buildStatusRecord({ registry, unitId: issue.identifier, ...facts });
  try {
    await writeBack({
      trackerImpl: ctx.config.project.tracker,
      issueKey: issue.identifier,
      identifier: issue.identifier,
      record,
      ...(report ? { report } : {}),
      registry,
      writer: SCHEDULER_WRITER,
      repoRoot: ctx.opts.repoRoot,
      ...(ctx.opts.terafactoryRoot !== undefined ? { terafactoryRoot: ctx.opts.terafactoryRoot } : {}),
      ...(ctx.opts.env !== undefined ? { env: ctx.opts.env } : {}),
    });
  } catch (err) {
    if (!(err instanceof TrackerWriteBackError)) throw err;
    ctx.writebackErrors.push({ identifier: issue.identifier, message: err.message });
  }
  // The ticket's own status follows the unit, where WORKFLOW.md maps it.
  try {
    await syncTrackerStatus({
      kind: ctx.trackerKind, kanbanPath: kanbanPathOf(ctx.workflow), issueKey: issue.identifier, state: trackerState ?? record.state, statusMap: statusMapFrom(ctx.workflow), repoRoot: ctx.opts.repoRoot,
      ...(ctx.opts.terafactoryRoot !== undefined ? { terafactoryRoot: ctx.opts.terafactoryRoot } : {}),
      ...(ctx.opts.env !== undefined ? { env: ctx.opts.env } : {}),
    });
  } catch (err) {
    if (!(err instanceof TrackerWriteBackError)) throw err;
    ctx.writebackErrors.push({ identifier: issue.identifier, message: err.message });
  }
}

interface Dispatched {
  readonly result: UnitResult;
  readonly traceId: string;
  readonly registry: RunRegistry;
  readonly branch?: string;
  readonly prUrl?: string;
  /** The builder's own lesson, read from where the loop kept it. */
  readonly lesson?: LessonRead;
}

/** A product's planning unit: the factory's own queued work labelled plan, which only the floor's description of a new product makes. */
function planningUnit(ctx: DispatchContext, issue: Issue): boolean {
  return ctx.project !== undefined && issue.labels.includes(PLAN_LABEL);
}

/** Where a product plan's stories go: the project's tracker, under the plan's epics, every one waiting in its backlog (ADR-109). */
function productSink(ctx: DispatchContext, issue: Issue): ProductPlanSink {
  const { config, opts } = ctx;
  const project = ctx.project!;
  const extra = { ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) };
  const product = issue.title.replace(/^Plan /, "").replace(/ from its description$/, "");
  const backlog = backlogStatesFrom(project.workflow)[0] ?? "Backlog";
  if (project.trackerKind === "kanban") {
    // kanban.md has no epics of its own: each card names its epic in an Epic: line, under the plan as its parent.
    const base = kanbanChildSink({ path: join(opts.repoRoot, kanbanPathOf(project.workflow)), keyPrefix: config.project.tracker_key, activeState: backlog });
    return productPlanSink(base, { epic: async () => issue.identifier });
  }
  const base = trackerChildSink({ trackerImpl: config.project.tracker, projectKey: config.project.tracker_key, activeState: trackerConfigFrom(project.workflow).active_states[0] ?? "Ready", repoRoot: opts.repoRoot, ...extra });
  return productPlanSink({ create: base.create.bind(base), link: base.link.bind(base) }, {
    epic: (title) => createEpic({ trackerImpl: config.project.tracker, projectKey: config.project.tracker_key, title: title ?? `Build ${product}`, description: title ? `${title}: part of ${product}, planned from its description (${issue.identifier}).` : issue.description ?? "", repoRoot: opts.repoRoot, ...extra }),
  });
}

async function dispatchIssue(ctx: DispatchContext, issue: Issue): Promise<Dispatched> {
  const { opts, config } = ctx;
  const repoRoot = opts.repoRoot;
  const unitId = issue.identifier;
  const run = intake({
    consumerRoot: repoRoot, sourceKey: trackerSourceKey(ctx.trackerKind, issue.identifier), deliveryId: ctx.deliveryId, policyDigest: ctx.policyDigest, repoll: true,
    title: issue.title, url: issue.url, blockedBy: issue.blocked_by.map((b) => b.identifier ?? b.id).filter((k): k is string => typeof k === "string"),
    ...(issue.relationship ? { relationship: issue.relationship } : {}),
  });
  // The ticket as the floor added to it: criteria a person approved when it maps none, and clarifications; the prompt, the Spec tab and the certifier all read them from its text.
  issue = ticketAsPrompted(run.runDir, issue, ctx.trackerKind);
  // A project with no checks yet (a fresh repository): its first change also sets up the CI later changes are certified on (R4).
  if (config.certify.required_gates.length === 0) issue = { ...issue, description: `${issue.description ?? ""}\n\n${firstChangeCriterion(unitId, config.project.default_base, firstChangeCiCheck(config))}`.trimStart() };
  const { registry } = run;
  const traceId = registry.runTraceId;
  let branch: string | undefined;
  let prUrl: string | undefined;
  const done = (result: UnitResult): Dispatched => ({ result, traceId, registry, lesson: readLesson(lessonPath(run.runDir, unitId)), ...(branch !== undefined ? { branch } : {}), ...(prUrl !== undefined ? { prUrl } : {}) });
  const current = registry.unit(unitId);
  const state = current?.state ?? "queued";
  // A unit a recovery sent back to planning or building is this pass's to continue; any other started unit is not.
  const reentered = (state === "planned" || state === "building") && reenteredByRecovery(run.runDir, unitId);
  if (state !== "queued" && !reentered) {
    // Waiting for a person to merge it past a baseline exception: merged, closed, void, or still waiting (ADR-069 D6).
    const watched = state === "verifying" && !(ctx.trusted instanceof PolicyResolutionError) ? await watchExceptedMerge({
      consumerRoot: repoRoot, runDir: run.runDir, unitId, gitHost: config.project.git_host, defaultBase: config.project.default_base, trusted: ctx.trusted,
      ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
    }) : null;
    if (watched?.kind === "waiting") return done({ identifier: unitId, runId: run.runId, kind: "skipped", state });
    if (watched?.kind === "closed") {
      const detail = `pull request #${watched.prNumber} was closed without merging; nothing merged past the exception`;
      haltUnit(repoRoot, registry, unitId, "not_certified", detail);
      return done({ identifier: unitId, runId: run.runId, kind: "halted", reason: "not_certified", detail });
    }
    if (watched?.kind === "void") {
      const detail = `the exception to merge past ${watched.gate} ended: ${watched.why}. Resume once ${watched.gate} passes on the default branch, or grant a new exception`;
      haltUnit(repoRoot, registry, unitId, "baseline_failing", detail, watched.gate);
      return done({ identifier: unitId, runId: run.runId, kind: "halted", reason: "baseline_failing", detail });
    }
    if (watched?.kind === "merged") {
      registry.recordUnitEvent(unitId, "unit.merged_with_exception", {
        merged_by: watched.mergedBy, merge_commit: watched.mergeCommit, ...(watched.prNumber !== undefined ? { pr_number: watched.prNumber } : {}),
        exceptions: watched.exceptions.map((e) => ({ exception_id: e.exception_id, gate_id: e.gate_id, fix: e.fix, granted_by: [...e.granted_by] })) as [never, ...never[]],
      }, SCHEDULER_WRITER);
      registry.transitionUnit(unitId, "superseded", SCHEDULER_WRITER);
      registry.endRun("superseded", SCHEDULER_WRITER);
      return done({ identifier: unitId, runId: run.runId, kind: "merged_with_exception", mergedBy: watched.mergedBy, gates: watched.exceptions.map((e) => e.gate_id) });
    }
    // No pass is at work on it (the line's passes skip units in flight): a unit left mid-station gets a way on.
    const stranded = strandedHalt(run.runDir, unitId, state);
    if (stranded) {
      haltUnit(repoRoot, registry, unitId, stranded.code, stranded.detail);
      return done({ identifier: unitId, runId: run.runId, kind: "halted", reason: stranded.code, detail: stranded.detail });
    }
    return done({ identifier: unitId, runId: run.runId, kind: "skipped", state });
  }
  const attemptsBefore = reentered ? current?.attempts_count ?? 0 : 0;
  // An attempt the agent's account cut short (agent_limit) built nothing, so it is not counted against the ticket's budget.
  // Attempts that tell nothing of the agent's work spend none of its allowance: cut short by an account's limit, or made by no agent at all.
  const cutShort = reentered ? registry.unitEvents(unitId).filter((e) => (e.type === "unit.halted" && (e.payload as { halt_code?: string }).halt_code === "agent_limit") || (e.type === "agent.limited" && e.attempt_no !== null && e.attempt_no !== undefined) || (e.type === "attempt.started" && e.actor.id === "none")).length : 0;

  const halted = (reason: string, detail: string, firstChange = false, mergeHere = false) => {
    // A not-certified hold the sandbox caused says so, and offers checking again first.
    const unrun = reason === "not_certified" && !firstChange && checksUnrun(repoRoot, run.runDir, unitId);
    // One held only by its compliance documents is built and checked: it says so, with checking again after them first.
    const documents = reason === "not_certified" && !firstChange && !unrun && !(ctx.trusted instanceof PolicyResolutionError) && documentsHolding(repoRoot, run.runDir, unitId, ctx.trusted.config.packs ?? []).only;
    haltUnit(repoRoot, registry, unitId, reason, detail, undefined, firstChange, mergeHere, unrun, documents);
    return done({ identifier: unitId, runId: run.runId, kind: "halted", reason, detail, ...(unrun ? { machine: true as const } : {}) });
  };

  // The ticket's runner (FR-RUNNER-01): factory.runner, or runner.by_ticket_class; one this loop cannot provide HALTs, never runs weaker.
  const ticketClass = ticketClassOf({ labels: issue.labels, predictedFiles: predictedFilesOf(issue) }, config.routing.ticket_classes);
  // Preparing the workspace is timed from the runner's making, which builds a project's toolchain image, to its checks container attached.
  const workspaceTimed = startPhase(registry, unitId, "workspace", SCHEDULER_WRITER);
  let runner: Runner;
  // Where the unit's runner puts sessions: a read-only one (the rules inspector's) goes in a sandbox of the same kind.
  let placedRunner: { readonly kind: RunnerKind; readonly runner: RunnerConfig } | undefined;
  try {
    // On a Team Server, sessions never run unsandboxed in the server itself.
    const placed = serverSandbox(runnerKindFor(config.factory.runner, config.runner, ticketClass), config.runner, opts.env ?? process.env);
    placedRunner = placed;
    runner = runnerFor(placed.kind, repoRoot, placed.runner, ctx.runners ?? SHIPPED_RUNNERS, opts.env ?? process.env, { turnTimeoutMs: config.factory.timeout_minutes * 60_000 });
  } catch (err) {
    if (err instanceof RunnerUnsupportedError) return halted(err.failure_mode, err.message);
    throw err;
  }
  branch = unitBranch(unitId);
  // A fresh ticket starts from the default branch as the host has it, never a local ref merges on the host left behind (testbed AW-108).
  if (!reentered && config.project.git_host !== "none") {
    const synced = syncBaseWithHost(repoRoot, config.project.default_base, FETCH_TIMEOUT_MS);
    if (synced.kind === "failed") return halted("git_error", `${unitId} cannot start from the latest ${config.project.default_base}: ${synced.detail}`);
  }
  let workspace: WorkspaceRef;
  try {
    workspace = runner.prepare(unitId, config.project.default_base, branch, reentered);
  } catch (err) {
    if (err instanceof RunnerUnsupportedError) return halted(err.failure_mode, err.message);
    return halted("git_error", `${runner.kind} runner could not prepare ${branch}: ${errorMessage(err)}`);
  }
  // The unit's checks in a container with the CI's toolchain while its agent runs here (R2); refused like any runner policy.
  let checks: { readonly container: CheckContainer; readonly ws: WorkspaceRef } | undefined;
  if (runner.kind === "local" && config.runner.checks_container) {
    try {
      const container = dockerChecks(opts.repoRoot, config.runner.checks_container, "docker", opts.env ?? process.env);
      checks = { container, ws: container.attach(workspace) };
    } catch (err) {
      runner.destroy(workspace);
      if (err instanceof RunnerUnsupportedError) return halted(err.failure_mode, err.message);
      throw err;
    }
  }
  workspaceTimed();
  // The unit's slot on the line: taken once its agent is known, given back when its building ends or on any way out.
  let releaseSlot: (() => void) | undefined;
  // Destroyed on every path once the unit's pass ends; only a halted unit's is kept, and only when policy says so (contract rule 3).
  try {
    return await afterPrepare(workspace);
  } finally {
    releaseSlot?.();
    checks?.container.detach(checks.ws);
    if (!(config.runner.retain_halted && registry.unit(unitId)?.state === "halted")) runner.destroy(workspace);
    removeHoldoutCopies(repoRoot, unitId);
  }

  async function afterPrepare(workspace: WorkspaceRef): Promise<Dispatched> {

  // What a session wrote as root in its sandbox is the loop's user's again before the loop reads, commits or removes it.
  const handBack = (path?: string): void => runner.reclaim?.(workspace, path);
  let packagesProposed = false;

  // Resumed after a red base was fixed: rebase onto the default branch as it is now before anything is checked.
  const baseResumed = reentered && lastHaltCode(run.runDir, unitId) === "baseline_failing";
  // Baseline exceptions in force for the unit's commit as it is now (ADR-069); read afresh, so one that went void is seen.
  const inForce = (): ReadonlyMap<string, InForce> => ctx.trusted instanceof PolicyResolutionError
    ? new Map()
    : exceptionsInForce(repoRoot, unitId, { subject: unitSubject(workspace.path, ctx.trusted.commit), policyDigest: ctx.trusted.digest, defaultBranch: config.project.default_base }).inForce;

  // What the ticket points at that the builder's sandbox cannot reach (a CI job's log) is read here, with the platform's
  // own access, and given to the session; the same is done once more if the builder declines for want of it.
  const evidenceRead = new Set<string>();
  const referencesIn = (text: string) => (config.project.git_host === "none" ? [] : ticketReferences(text, repositoryOf(repoRoot)));
  const readEvidence = async (refs: ReturnType<typeof referencesIn>) => {
    const evidence = await fetchTicketEvidence(refs, {
      repoRoot, gitHost: config.project.git_host, already: evidenceRead,
      ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
    });
    for (const key of evidence.read) evidenceRead.add(key);
    return evidence;
  };
  // Nothing is awaited for a ticket that names nothing: a start is not delayed by what is not there.
  const named = referencesIn(`${issue.title}\n${issue.description ?? ""}`);
  const evidenceText = named.length > 0 ? evidenceSection(await readEvidence(named)) : null;

  let promptPath: string;
  let ticket: ReturnType<typeof extensions.ticket>;
  try {
    ticket = extensions.ticket({ unitId, repoRoot, workspacePath: workspace.path, issue: { description: issue.description ?? "", labels: issue.labels }, config, ask: readOnlyAsker(config, ctx.workflow, repoRoot, placedRunner, opts.env ?? process.env) });
    // A continued unit gets a fresh prompt from the ticket as it is now, in the next attempt's own directory.
    promptPath = writeAttemptPrompt(run.runDir, unitId, { issue, workflow: ctx.workflow, worktree: workspace.path, lessonsRoot: repoRoot, attempt: attemptsBefore + 1, guidance: config.context.guidance, ...(evidenceText ? { evidence: evidenceText } : {}), ...ticket.prompt, standardWork: [...standardWorkFor(config.packs, issue.labels), ...(planningUnit(ctx, issue) ? [planningStandardWork(issue.title.replace(/^Plan /, "").replace(/ from its description$/, ""))] : [])] });
  } catch (err) {
    if (err instanceof LinkedSpecError || err instanceof TemplateRenderError || err instanceof TemplateParseError) return halted("input_invalid", err.message);
    throw err;
  }
  // What the unit is held to, on record before it is built: the ticket text and its criteria mapped to checks (FR-PLAN-02).
  writeTicketText(run.runDir, unitId, issue);
  // An extension marks what its project cannot assess, such as a criterion measured on an outside system nothing connects.
  const criteria = extensions.criteria(config, unitCriteriaFor(run.runDir, issue));
  writeTraceabilityReport(run.runDir, auditTraceability(unitId, criteria));
  const unitCriteria: AcceptanceCriterion[] = [...(criteria ?? [])];
  if (state === "queued") registry.transitionUnit(unitId, "planned", SCHEDULER_WRITER);
  // harness: auto picks the agent from this repository's own outcomes, and says why, before the unit is built (FR-ROUTE-01).
  let agent: string = config.factory.harness;
  let candidate = agent;
  if (agent === "auto") {
    const decision = route(unitId, ticketClass, computeTelemetry(repoRoot, telemetryWindow(new Date(), config.routing.window_days), { pairs: true }), config.routing);
    registry.recordUnitEvent(unitId, "routing.decided", decision, ROUTER_WRITER);
    agent = decision.choice;
    candidate = decision.candidate ?? agent;
  }
  // An agent at its usage limit is set aside: the ticket starts with the next ready one policy names.
  const inspectorAgent = ctx.inspector?.station.harness;
  const atLimit = fallbackOf(config).length > 0 ? limitedAgents(repoRoot, new Date()).get(agent) : undefined;
  let handedOver = false;
  if (atLimit) {
    const next = nextAgent(opts, config, [agent], inspectorAgent);
    registry.recordUnitEvent(unitId, "agent.limited", { agent, station: "builder", until: atLimit.until, handed_to: next }, SCHEDULER_WRITER);
    if (!next) return halted("agent_limit", `every agent the policy names is at its usage limit: ${limitsText(repoRoot)}`);
    agent = next;
    candidate = next;
    handedOver = true;
  }
  // No agent session, builder or inspector, starts until the line has a slot for this agent and runner.
  releaseSlot = await ctx.slots.acquire({ unitId, harness: agent, runner: runner.kind }, (wait) => {
    // Said on its card while it waits; a record that fails never holds the unit up.
    try {
      registry.recordUnitEvent(unitId, "unit.waiting", { reason: "slot", on: [wait.key] }, SCHEDULER_WRITER);
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ event: "loop.waiting_unrecorded", unit_id: unitId, detail: redactText(errorMessage(err)) })}\n`);
    }
  });
  // On a Team Server, units building at once across every project stay within the server's limit too.
  const serverMax = Number(process.env["TERA_SERVER_MAX_CONCURRENT"] ?? "");
  const serverData = process.env["TERA_SERVER_DATA"];
  if (serverData && Number.isInteger(serverMax) && serverMax > 0) {
    const lineSlot = releaseSlot;
    const serverSlot = await acquireServerSlot(serverData, serverMax, basename(repoRoot), unitId, () => {
      try {
        registry.recordUnitEvent(unitId, "unit.waiting", { reason: "slot", on: ["server"] }, SCHEDULER_WRITER);
      } catch (err) {
        process.stderr.write(`${JSON.stringify({ event: "loop.waiting_unrecorded", unit_id: unitId, detail: redactText(errorMessage(err)) })}\n`);
      }
    });
    releaseSlot = () => {
      serverSlot();
      lineSlot();
    };
  }
  // A runner whose sessions run elsewhere (GitHub Actions) brings the client for them.
  let harness: HarnessClient;
  try {
    harness = runner.client?.(workspace, candidate) ?? (handedOver ? ctx.fallbackClient(agent, "builder") : ctx.clientFor(candidate));
  } catch (err) {
    // A session that cannot start stops the unit with its reason, to resume once Settings are fixed: never a job that dies and leaves it building.
    if (err instanceof OrchestratorConfigError) return halted("harness_unavailable", redactText(err.message));
    throw err;
  }

  // A continued unit goes on from the default branch as it is now, its builder resolving any conflict once (testbed AW-108);
  // resumed on a baseline exception, the commit it was granted for is what goes on: not rebased.
  if (reentered && !(baseResumed && inForce().size > 0)) {
    const resolve = conflictResolver({
      registry, runDir: run.runDir, unitId, title: issue.title, defaultBase: config.project.default_base, harness, policyDigest: ctx.policyDigest,
      agent, commitAuthor: config.factory.commit_author, writer: { kind: "harness", component: agent }, timeoutMs: config.factory.timeout_minutes * 60_000, afterSession: handBack,
    });
    const rebased = await rebaseContinued({
      worktree: workspace.path, branch: branch!, defaultBase: config.project.default_base, gitHost: config.project.git_host,
      resolve: (c) => resolve({ unitId, ...c }),
      ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
    });
    if (rebased.kind === "conflict") return halted("merge_conflict_unresolvable", rebased.detail);
    if (rebased.kind === "error") return halted("git_error", rebased.detail);
  }

  // A unit filed from the floor to fix a check the default branch fails treats that failure on its base as its own (D1).
  const fixesBaseline = fixedGates(repoRoot, unitId);
  // A retry reads its checks' whole output and its previous change from the builder's own home, never the inspector's.
  const retryFiles = runner.feedbackHome ? feedbackFiles(runner.feedbackHome(workspace)) : undefined;
  // Where the unit's services run when its checks run in a container: the sandbox's network, or the checks container's own.
  const serviceNetwork = runner.serviceNetwork ? runner.serviceNetwork(workspace) : checks ? checks.container.network(checks.ws) : undefined;
  // The none agent changes nothing, so there is nothing to check or certify.
  const verification: UnitVerificationContext | undefined = ctx.trusted instanceof PolicyResolutionError || harness.doesNoWork === true ? undefined : {
    policy: ctx.trusted,
    consumerRoot: repoRoot,
    worktree: workspace.path,
    registry,
    unitId,
    attemptsBefore,
    // What each extension read from the ticket, for its gates (an extension's own checks).
    extension: ticket.state,
    // A gate is bounded like the attempt it checks.
    gateTimeoutMs: config.factory.timeout_minutes * 60_000,
    // On a git host the verdict is published on the PR's commit as `terafactory/certify`.
    // Every certificate, with its evidence and the unit's provenance, is also committed to the repository's records branch.
    onCertificate: async (certificate) => {
      if (config.project.git_host !== "none") await publishCertificate(ctx, workspace.path, unitId, certificate);
      await publishUnitRecords(ctx, repoRoot, run.runDir, unitId, certificate);
      // What the certified attempt's session installed in its sandbox is proposed for the project's toolchain, once.
      const installed = certificate.verdict === "CERTIFIED" && !packagesProposed ? runner.installedPackages?.(workspace) ?? [] : [];
      if (installed.length > 0) {
        packagesProposed = true;
        registry.recordUnitEvent(unitId, "unit.packages_installed", { packages: [installed[0]!, ...installed.slice(1)] }, SCHEDULER_WRITER);
      }
    },
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    // The certifier holds the unit to the criteria recorded above (FR-PLAN-02), and to any the inspector drafts.
    criteria: unitCriteria,
    runDir: run.runDir,
    // The unit's gates run where its agent ran: in the container for a docker unit, never weaker.
    // On the local runner they run on this host, where a failure can be compared with the base's.
    ...(checks ? { exec: ((command, cwd, timeoutMs, env, _onOutput, _signal, names) => checks!.container.exec(checks!.ws, command, cwd, timeoutMs, env, undefined, undefined, names)) satisfies GateExec }
      : runner.kind !== "local" ? { exec: ((command, cwd, timeoutMs, env, _onOutput, _signal, names) => runner.exec(workspace, command, cwd, timeoutMs, env, names)) satisfies GateExec } : {}),
    ...(fixesBaseline.length > 0 ? { fixesBaseline } : {}),
    ...(retryFiles ? { feedbackFiles: retryFiles } : {}),
    // Listed on the certificate; they never change its verdict (ADR-069 D3).
    exceptions: () => [...inForce().values()],
    // The local merge queue runs every check whole on the merged revision, so attempts run only what covers their change.
    ...(config.factory.auto_merge && config.factory.merge_queue === "local" && inForce().size === 0 ? { fullInMergeQueue: true } : {}),
    ...(opts.documentAgent ? { documentAgent: () => opts.documentAgent!(repoRoot) } : {}),
    // On this machine, the CI services a check needs are started from the CI's own declaration (AC2).
    // The unit's own services: on loopback for checks here, on the unit's network in a sandbox or beside its checks container (ADR-095).
    ...((runner.kind === "local" && !checks) || serviceNetwork ? { services: dockerServices({ unitId, ...(serviceNetwork ? { network: serviceNetwork } : {}), ...(runner.containerRuntime ? { runtime: runner.containerRuntime } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) }) } : {}),
    ...(serviceNetwork ? { servicesIsolated: true } : {}),
    secrets: (names: readonly string[]) => secretsFor(repoRoot, names),
    // Each holdout copy's own services on the change, as the base run's proofs get them.
    ...((runner.kind === "local" && !checks) || serviceNetwork ? { holdoutServices: (copy: string) => dockerServices({ unitId, role: `holdout-${copy}`, ...(serviceNetwork ? { network: serviceNetwork } : {}), ...(runner.containerRuntime ? { runtime: runner.containerRuntime } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) }) } : {}),
  };
  // The inspector writes its holdout tests while the builder works; the first verify waits for them (ADR-065).
  const inspector = ctx.inspector;
  // An extension's graph for the unit's sessions, each where it runs: this host's kept graph, or a copy in its sandbox's home.
  const sessionFor = async (role: "builder" | "inspector") => {
    const got = await extensions.unit({ unitId, repoRoot, workspacePath: workspace.path, issue: { description: issue.description ?? "", labels: issue.labels }, role, env: opts.env ?? process.env, config, runner, workspace, traceId: registry.runTraceId });
    return { providers: [...got.contextProviders], unavailable: got.unavailable ?? [] };
  };
  const builderSession = await sessionFor("builder");
  const inspectorSession = inspector && runner.agentHome ? await sessionFor("inspector") : builderSession;
  const providersOf = (e: { readonly providers: readonly ContextProvider[] }): ContextProvider[] => [...e.providers];
  const providerIds = (e: { readonly providers: readonly ContextProvider[] }): string[] => [...ctx.context.available.map((p) => p.id), ...e.providers.map((p) => p.id)];
  // The policy says how holdout files run, or the base revision's own manifests do (ADR-083); never the change.
  const runners = holdoutCommandsDeclared(config) ? [] : detectedRunners(repoRoot, config.project.default_base);
  // Resumed on a signature: the same revision is certified on the proofs it passed, never on tests written afresh (ACQA-81).
  const signedResume = reentered && lastHaltCode(run.runDir, unitId) === "not_certified" && signedSinceHalt(run.runDir, unitId);
  // Stopped when the unit ends without needing the proofs, so a halted ticket never holds the slot for an inspector's session (ACQA-16).
  const inspectorStop = new AbortController();
  // On a target, the scenarios an extension reads from the ticket's own text: the inspector's alone.
  const scenarios = extensions.scenarios({ repoRoot, config, description: issue.description ?? "", ...(opts.env !== undefined ? { env: opts.env } : {}) });
  const inspectWith = (station: Station, client: HarnessClient, objection?: Objection) => runInspection({
    abort: inspectorStop.signal,
    consumerRoot: repoRoot, runDir: run.runDir, unitId, issue, criteria, checks: config.certify.required_gates, station, testCommands: holdoutCommands(config, runners), runners, client, live: inspector!.live,
    // The inspector's session in the unit's sandbox, beside the builder's and apart from it (ADR-092).
    ...(runner.launchAt ? { launchAt: (path: string, command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>) => runner.launchAt!(workspace, path, "inspector", command, envNames, secrets), sandboxed: isolationOf(runner.kind, runner.containerRuntime) !== "none", afterSession: handBack } : {}),
    // What the repository is and how its tests are written, from AGENTS.md as the base holds it.
    repository: inspectorBrief(baseAgentsMd(repoRoot, config.project.default_base), baseNarrativeFile(repoRoot, config.project.default_base)),
    base: config.project.default_base, policyDigest: ctx.policyDigest, registry, rateCard: config.factory.rate_card,
    runner: { kind: runner.kind, isolation: isolationOf(runner.kind, runner.containerRuntime), environmentId: environmentFingerprint(currentEnvironment()) },
    contextProviders: providerIds(inspectorSession), unitContextProviders: providersOf(inspectorSession),
    proofs: {
      consumerRoot: repoRoot, unitId, worktree: verification!.worktree, policy: verification!.policy, timeoutMs: verification!.gateTimeoutMs, ...(verification!.env !== undefined ? { env: verification!.env } : {}), ...(verification!.exec ? { exec: verification!.exec } : {}),
      // Each holdout copy's own services, fresh for its run: the same the change's runs get.
      ...(verification!.holdoutServices ? { services: verification!.holdoutServices } : {}),
      ...(runner.serviceNetwork ? { servicesIsolated: true } : {}),
      secrets: (names: readonly string[]) => secretsFor(repoRoot, names),
    },
    ...(objection !== undefined ? { objection } : {}),
    ...(scenarios ? { scenarios } : {}),
    ...(signedResume && objection === undefined ? { keep: true } : {}),
  });
  // An inspector at its usage limit is handed over too, to an agent other than the builder where one is ready.
  const inspectHandingOver = async (objection?: Objection): Promise<Inspection> => {
    let station = inspector!.station;
    let client = inspector!.client;
    const limited = fallbackOf(config).length > 0 ? limitedAgents(repoRoot, new Date()).get(station.harness) : undefined;
    if (limited) {
      const next = nextAgent(opts, config, [station.harness], agent, "inspector");
      registry.recordUnitEvent(unitId, "agent.limited", { agent: station.harness, station: "inspector", until: limited.until, handed_to: next }, SCHEDULER_WRITER);
      if (next) {
        // An agent whose session cannot start is not handed the inspection; its own agent's limit then stops the unit as before.
        try {
          client = ctx.fallbackClient(next, "inspector");
          station = { ...station, harness: next };
        } catch (err) {
          if (!(err instanceof OrchestratorConfigError)) throw err;
          process.stderr.write(`${JSON.stringify({ event: "inspector.handover_failed", unit_id: unitId, agent: next, failure_mode: "harness_unavailable", detail: redactText(err.message) })}\n`);
        }
      }
    }
    for (;;) {
      const i = await inspectWith(station, client, objection);
      if (i.kind === "written" && (i.unsound?.length ?? 0) > 0 && objection === undefined) return secondOpinion(i, station);
      if (i.kind !== "failed" || i.failure_mode !== INSPECTION_AGENT_LIMIT) return i;
      const next = await setAside(opts, config, registry, unitId, station.harness, "inspector", i.detail, agent);
      if (!next) return i;
      station = { ...station, harness: next };
      client = ctx.fallbackClient(next, "inspector");
    }
  };
  // Proofs the inspector left proving nothing on the base go once to another ready agent to correct, rather than to the builder as criteria nobody can prove (QA 2026-10-16).
  const secondOpinion = async (first: Extract<Inspection, { kind: "written" }>, by: Station): Promise<Inspection> => {
    const next = nextAgent(opts, config, [by.harness], agent, "inspector");
    if (!next) return first;
    // An objection makes the inspection afresh: the first one's files and base runs are kept aside, to stand if the second writes nothing.
    const kept = dirname(first.filesDir);
    const aside = `${kept}.first`;
    rmSync(aside, { recursive: true, force: true });
    cpSync(kept, aside, { recursive: true });
    try {
      const second = await inspectWith({ ...by, harness: next }, ctx.fallbackClient(next, "inspector"), { from: "unsound", text: first.unsound!.join("\n") });
      if (second.kind === "written") return second;
      rmSync(kept, { recursive: true, force: true });
      renameSync(aside, kept);
      return first;
    } finally {
      rmSync(aside, { recursive: true, force: true });
    }
  };
  const drafted = (i: Inspection): Inspection => {
    if (i.kind === "written" && i.drafted) {
      unitCriteria.push(...(extensions.criteria(config, i.criteria ?? null) ?? []).filter((c) => !unitCriteria.some((u) => u.ac_id === c.ac_id)));
      writeTraceabilityReport(run.runDir, auditTraceability(unitId, unitCriteria));
      // Drafted in the loop, they are approved as drafted, as a ticket's drafted criteria are when it is taken in (ADR-097): whether a slot was free when it arrived must not decide whether its failures reach the builder.
      const target = `${unitId}:${draftedCriteriaDigest(i)}`;
      if (!readEventLog(eventsPath(run.runDir)).some((e) => e.unit_id === unitId && e.type === "operator_action" && (e.payload as { action?: string; target?: string }).action === "approve_criteria" && (e.payload as { target?: string }).target === target)) {
        recordOperatorAction(repoRoot, DRAFT_APPROVER, { runId: run.runId, unitId, action: "approve_criteria", target, outcome: "approved as drafted, as a ticket's drafted criteria are when it is taken in" });
      }
    }
    return i;
  };
  // A planning unit writes a plan and no code: there is nothing for an inspector to prove.
  let inspection = verification && inspector && !planningUnit(ctx, issue) ? inspectHandingOver().then(drafted) : undefined;
  // What is wrong with the proofs goes back to the inspector as often as it is new (ADR-097): the same objection on proofs it kept is not put again.
  let reviews = 0;
  const keptOn = new Set<string>();
  const disputeInspection = inspection ? async (objection: Objection): Promise<ReviewOutcome> => {
    const asked = `${proofsDigest(await inspection!)}\0${objection.from}\0${objection.text}`;
    if (reviews >= MAX_PROOF_REVIEWS || keptOn.has(asked)) return "spent";
    reviews++;
    const before = proofsDigest(await inspection!);
    inspection = inspectHandingOver(objection).then(drafted);
    const after = await inspection;
    if (after.kind !== "written") return "spent";
    if (proofsDigest(after) !== before) return "revised";
    keptOn.add(asked);
    return "kept";
  } : undefined;
  const revealProofs = inspection ? async (acIds: readonly string[]) => revealedProofs(await inspection!, acIds) : undefined;
  // After an inspector revises its proofs only the hidden tests are new: the project's checks over the same revision are not run again.
  const everyCheck = verification ? concurrentSteps([oncePerRevision(verification, combineSteps([localGates(verification), integrityGate(verification)])), inspection ? holdoutGate(verification, () => inspection!, inspector!.station.id) : undefined]) : undefined;
  // A signature changes nothing about the code: the revision that passed every check is certified on that evidence, not checked a second time.
  const verify = verification && signedResume ? reusingCheckedRevision(verification, everyCheck, inspection !== undefined) : everyCheck;

  let unitOutcome: RunUntilMergedOutcome | undefined;
  const runUnit = async (): Promise<void> => {
      await writeStatus(ctx, registry, issue, { branch: branch! });
      // What the agent is doing, live on the floor, from its client and its own hooks.
      const agentId = agent;
      const activityWriter = { kind: "harness" as const, component: agentId };
      const recorder = activityRecorder((a) => registry.recordUnitEvent(unitId, "harness.activity", a, activityWriter), {
        // The builder's plan as it changes, for the card's progress and the Plan tab.
        onPlan: (entries) => registry.recordUnitEvent(unitId, "agent.plan_updated", { station: builderStation(config).id, entries: entries.map((e) => ({ step: redactText(e.step), status: e.status })) }, activityWriter, (registry.unit(unitId)?.attempts_count ?? 0) + 1),
      });
      // The project's database and cache for the builder's session, as it would have them working alone.
      const builderServices = verification && runner.serviceNetwork ? await startBuilderServices(verification.policy, dockerServices({ unitId, network: runner.serviceNetwork(workspace), role: "builder", ...(runner.containerRuntime ? { runtime: runner.containerRuntime } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) })) : undefined;
      for (const f of builderServices?.failed ?? []) process.stderr.write(`${JSON.stringify({ event: "builder.service_unavailable", failure_mode: "service_unavailable", unit_id: unitId, service: f.name, detail: redactText(f.detail) })}\n`);
      ctx.live.set(unitId, { recorder, env: writeHookConfig(repoRoot, agentId, unitId, run.runId), launch: (command, envNames, secrets) => runner.launch(workspace, command, envNames, secrets, builderServices?.env), sandboxed: isolationOf(runner.kind, runner.containerRuntime) !== "none", contextProviders: providersOf(builderSession) });
      // A provider the session cannot have is noted, never fatal (FR-CONTEXT-01).
      for (const u of [...ctx.context.unavailable, ...builderSession.unavailable]) registry.recordUnitEvent(unitId, "context.unavailable", { provider_id: u.id, reason: u.reason }, SCHEDULER_WRITER);
      try {
      unitOutcome = await runUnitUntilMerged({
        unitId,
        worktree: workspace.path,
        promptPath,
        branch: branch!,
        base: config.project.default_base,
        prTitle: `${issue.identifier}: ${issue.title}`,
        // The person who sent the ticket is named beside the agent, whichever identity pushes.
        // An extension derives files from the agent's work before each attempt is committed (a recovered specification and its features, for one).
        derive: (w: string) => extensions.derive(w, config),
        // Each extension's section opens the description (its last impact evidence, for one).
        prBody: () => [`Resolves ${issue.identifier}.`, ...(issue.relationship?.requester ? [`Requested by ${issue.relationship.requester}.`] : []), ...extensions.report(run.runDir, unitId, ticket.state).map((s) => s.markdown)].join("\n\n"),
        ...(issue.relationship?.requester ? { requestedBy: issue.relationship.requester } : {}),
        harness,
        // `auto` is a routing choice, not an agent; until routing records its choice, the attempt is not attributed.
        agent,
        commitAuthor: config.factory.commit_author,
        removalsPath: removalsPath(run.runDir, unitId),
        // The builder's lesson is kept with the run, never committed.
        lessonPath: lessonPath(run.runDir, unitId),
        ...(disputeInspection ? { disputeInspection } : {}),
        ...(revealProofs ? { revealProofs } : {}),
        gatherEvidence: async (declined: string) => {
          const refs = referencesIn(declined);
          if (refs.length === 0) return null;
          const more = await readEvidence(refs);
          return more.items.length > 0 ? evidenceSection(more) : null;
        },
        // An account at its usage limit hands the ticket to the next ready agent instead of halting.
        onAgentLimit: async (limited, message) => {
          // With no other agent ready the unit halts agent_limit as before, and a person resumes it once the account is free.
          const next = await setAside(opts, config, registry, unitId, limited ?? agent, "builder", message, inspectorAgent);
          return next ? { harness: runner.client?.(workspace, next) ?? ctx.fallbackClient(next, "builder"), agent: next } : null;
        },
        ...(config.floor.public_url ? { floorUrl: config.floor.public_url } : {}),
        policyDigest: ctx.policyDigest,
        rateCard: config.factory.rate_card,
        gitImpl: config.project.git_host,
        repoRoot: workspace.path,
        consumerRoot: repoRoot,
        // A continued unit keeps the attempts it already spent; it always gets at least one more.
        maxAttempts: Math.max(1, config.factory.max_attempts - Math.max(0, attemptsBefore - cutShort)),
        repeatFailureLimit: config.factory.repeat_failure_limit,
        // Planning a product is the split itself: it is not asked to build first.
        splitAfterAttempts: planningUnit(ctx, issue) ? 0 : config.factory.split_after_attempts,
        ...(planningUnit(ctx, issue) ? { planning: { confirmed: issue.labels.includes(PLAN_CONFIRMED_LABEL) } } : {}),
        ciWaitMs: config.factory.ci_wait_minutes * 60_000,
        // A PR merges only through the merge queue, after it is CERTIFIED; green checks alone never merge it.
        autoMerge: false,
        // The checks the trusted policy needs from the PR's CI are waited for until each reports.
        ...(ctx.trusted instanceof PolicyResolutionError ? {} : { requiredChecks: ciGateIds(ctx.trusted), notApplicable: () => notApplicableForChange(repoRoot, workspace.path, config.project.default_base, ciGateIds(ctx.trusted as TrustedPolicy)) }),
        // A CI check the default branch already fails is not the change's (ADR-066 D8).
        ...(config.project.git_host !== "none" ? { failingOnBase: async (failing: readonly string[]) => (await failingOnBase({ repoRoot: workspace.path, gitHost: config.project.git_host, baseRef: `origin/${config.project.default_base}`, onCompared: (c) => registry.recordUnitEvent(unitId, "gate.compared_with_base", c, VERIFIER_WRITER), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) }, failing)).filter((g) => !fixesBaseline.includes(g) && !unitCriteria.some((c) => c.check === g && !c.check_ref)) } : {}),
        // The failure itself on a retry: the end of each failed check's log and its failing tests.
        ...(config.project.git_host !== "none" ? { failureDetails: async (failing: readonly string[]) => describeFailedRuns({ repoRoot: workspace.path, gitHost: config.project.git_host, unitId, commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace.path, encoding: "utf8" }).trim(), names: failing, reports: config.certify.ci_reports, traceId: registry.runTraceId, ...(opts.terafactoryRoot !== undefined ? { adapterRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) }) } : {}),
        registry,
        writer: SCHEDULER_WRITER,
        afterSession: () => handBack(),
        ...(verify ? { verify } : {}),
        ...(retryFiles ? { feedbackFiles: retryFiles } : {}),
        // A check a person granted an exception for goes on to wait for their merge instead of halting.
        ...(verification ? { excepted: (gates: readonly string[]) => allExcepted(gates, inForce()) } : {}),
        // A unit back at work, by a recovery or a worker restart after one, has what it committed checked before its agent works again.
        ...(reentered ? { recheckFirst: true } : {}),
        ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        // Each attempt's session provenance record, bound into its certificate (FR-PROV-01).
        provenance: {
          ...(agent !== "none" ? { agent: agent as AgentId } : {}),
          ...(workflowDigest(repoRoot) ? { workflowDigest: workflowDigest(repoRoot)! } : {}),
          policyDigest: ctx.trusted instanceof PolicyResolutionError ? ctx.policyDigest : ctx.trusted.digest,
          contextProviders: providerIds(builderSession),
          lessons: promptLessons({ worktree: workspace.path, lessonsRoot: repoRoot }),
          ticketClass,
          permissionTier: builderStation(config).autonomy,
          allowedCommands: builderStation(config).allowed_commands,
          writeScope: builderStation(config).write_scope,
          runner: { kind: runner.kind, isolation: isolationOf(runner.kind, runner.containerRuntime), environmentId: environmentFingerprint(currentEnvironment()), ...(workspace.image ? { imageDigest: imageDigest(workspace.image) } : {}) },
        },
      });
      } finally {
        recorder.flush();
        builderServices?.stop();
        ctx.live.delete(unitId);
        removeHookConfig(repoRoot, agentId, unitId);
      }
  };
  // A unit resumed in building already holds its WIP slot; the scheduler admits only planned units.
  const outcome = state === "building"
    ? await runUnit().then(() => ({ failed: [], budgetExceeded: undefined }), (err: unknown) => ({ failed: [{ failure_mode: failureModeOf(err), message: errorMessage(err) }], budgetExceeded: undefined }))
    : await dispatchFrontier({
      registry,
      runDir: run.runDir,
      consumerRoot: repoRoot,
      units: [{ unitId, dependsOn: [], predictedFiles: [], risk: "low", age: 0, harness: agent }],
      wipLimits: { perStation: config.factory.wip_limits.per_station, perHarness: config.factory.wip_limits.per_harness },
      maxConcurrent: 1,
      budgetLimits: budgetLimitsFromConfig(config.factory.budget),
      runUnit,
    });

  // A unit that ended without a change to check (the builder said it cannot build it, a person stopped it, it was split or its plan was refused)
  // has no use for proofs: the inspector's session ends now instead of holding the line's slot for minutes (ACQA-16).
  // One that halted for any other reason keeps its inspection, which a recovery reuses.
  const NO_USE_FOR_PROOFS = new Set(["ticket_not_buildable", "operator_stop", "no_change", "unit_plan_invalid"]);
  if (inspection && (unitOutcome?.kind === "decomposed" || unitOutcome?.kind === "triaged" || (unitOutcome?.kind === "halted" && NO_USE_FOR_PROOFS.has(unitOutcome.reason)))) inspectorStop.abort();
  // The inspector's worktree is removed before the unit moves on, however the builder ended.
  if (inspection) await inspection;
  // Building has ended: the next unit waiting for this agent or runner may start while this one is checked and certified.
  releaseSlot();
  const failure = outcome.failed[0];
  // An agent error no client typed that states its account's usage limit is the account's, not an unavailable agent.
  if (failure) {
    const kind = failure.failure_mode === "unclassified" ? messageFailureKind(failure.message) : undefined;
    // A refused credential is said as one, never as a limit or an agent that would not start.
    if (kind === "unauthorized") return halted("agent_signin", signinDetail(agent, failure.message));
    return halted(failure.failure_mode === "unclassified" ? (kind === "usage_limit" ? "agent_limit" : "harness_unavailable") : failure.failure_mode, failure.message);
  }
  if (outcome.budgetExceeded !== undefined && unitOutcome === undefined) {
    // dispatchFrontier already wrote the run's one budget_exceeded halt-log entry.
    registry.recordHalt(unitId, { code: "budget_exceeded", limit: runLimitWords(outcome.budgetExceeded, foldBudgetLedgers(readEventLog(eventsPath(run.runDir)), budgetLimitsFromConfig(config.factory.budget), new Date()).run) }, SCHEDULER_WRITER);
    return done({ identifier: unitId, runId: run.runId, kind: "halted", reason: "budget_exceeded", detail: outcome.budgetExceeded });
  }
  if (unitOutcome?.kind === "merged" && unitOutcome.prUrl !== undefined) prUrl = unitOutcome.prUrl;
  if (unitOutcome?.kind === "halted") return done({ identifier: unitId, runId: run.runId, kind: "halted", reason: unitOutcome.reason, detail: unitOutcome.detail });
  if (unitOutcome?.kind === "triaged") {
    // The description asked for no software (ADR-109): its reading is recorded for the person, and nothing is planned.
    const described = describedIn(issue.description ?? "");
    registry.recordUnitEvent(unitId, "plan.triaged", { ...unitOutcome.triage.triage, ...(described ? { description: described } : {}) }, DECOMPOSITION_WRITER);
    registry.transitionUnit(unitId, "superseded", DECOMPOSITION_WRITER);
    registry.endRun("superseded", DECOMPOSITION_WRITER);
    return done({ identifier: unitId, runId: run.runId, kind: "triaged", reading: unitOutcome.triage.triage.kind });
  }
  if (unitOutcome?.kind === "decomposed") {
    // The agent judged the ticket too large: its children re-enter the loop in dependency order (FR-PLAN-01).
    const plan = planningUnit(ctx, issue) ? productSink(ctx, issue) : null;
    const sink = plan ?? (ctx.trackerKind === "kanban"
      ? kanbanChildSink({ path: join(repoRoot, kanbanPathOf(ctx.workflow)), keyPrefix: /^(.+)-\d+$/.exec(unitId)?.[1] ?? config.project.tracker_key, activeState: trackerConfigFrom(ctx.workflow).active_states[0] ?? "Ready" })
      : trackerChildSink({ trackerImpl: config.project.tracker, projectKey: config.project.tracker_key, activeState: trackerConfigFrom(ctx.workflow).active_states[0] ?? "", repoRoot, ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}) }));
    let children;
    try {
      children = await decomposeTicket({ parentIdentifier: unitId, doc: unitOutcome.plan, sink, terafactoryRoot: opts.terafactoryRoot ?? defaultTerafactoryRoot() });
    } catch (err) {
      if (err instanceof DecompositionRejectedError) return halted("unit_plan_invalid", err.message);
      if (err instanceof TrackerWriteError) return halted("tracker_error", `${err.message} (children already created: ${err.created.map((c) => c.key).join(", ") || "none"})`);
      throw err;
    }
    // A unit plan has at least two children (unit-plan.schema.yaml), so the recorded list does too.
    const recorded = children.map((c) => ({ ref: c.ref, key: c.key })) as unknown as PayloadUnitDecomposed["children"];
    const epics = plan?.epics() ?? [];
    // A product plan keeps the words it was asked and how it read them, for the person reviewing it.
    const described = plan ? describedIn(issue.description ?? "") : "";
    // Its stack and the stories that change an earlier one, for the person reviewing it.
    const validated = plan ? await validateUnitPlan(unitOutcome.plan, unitId, opts.terafactoryRoot ?? defaultTerafactoryRoot()) : null;
    const notes = validated?.ok ? planNotes(validated.plan, children) : {};
    registry.recordUnitEvent(unitId, "unit.decomposed", { children: recorded, plan_digest: canonicalDigest(unitOutcome.plan), ...(epics.length > 0 ? { epics: epics.map((e) => ({ title: e.title, keys: [...e.keys] as [string, ...string[]] })) } : {}), ...(unitOutcome.reading ? { reading: unitOutcome.reading } : {}), ...(described ? { description: described } : {}), ...(notes.stack ? { stack: notes.stack } : {}), ...(notes.revisions ? { revisions: [...notes.revisions] } : {}) }, DECOMPOSITION_WRITER);
    registry.transitionUnit(unitId, "superseded", DECOMPOSITION_WRITER);
    // Its children run in their own runs; this one has nothing left to do.
    registry.endRun("superseded", DECOMPOSITION_WRITER);
    return done({ identifier: unitId, runId: run.runId, kind: "decomposed", children: children.map((c) => c.key) });
  }
  const onHost = config.project.git_host !== "none";
  const prNumber = unitOutcome?.kind === "merged" ? unitOutcome.prNumber : undefined;
  let ci: UnitCiContext | undefined;
  if (verification && onHost && prNumber !== undefined && registry.unit(unitId)?.state === "verifying") {
    // The PR's own CI is evidence too: wait for its required checks on this exact commit (FR-VERIFY-01).
    ci = {
      gitHost: config.project.git_host, branch: branch!, ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
      collect: (subject) => collectCiEvidence({
        policy: verification.policy, consumerRoot: repoRoot, repoRoot: workspace.path, gitHost: config.project.git_host, subject, registry, writer: VERIFIER_WRITER, unitId,
        attemptNo: attemptsBefore + (unitOutcome?.attempts ?? 1),
        notApplicable: notApplicableForChange(repoRoot, workspace.path, config.project.default_base, ciGateIds(verification.policy)),
        maxPolls: Math.max(DEFAULT_CI_MAX_POLLS, Math.ceil((config.factory.ci_wait_minutes * 60_000) / DEFAULT_CI_POLL_INTERVAL_MS)),
        ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
      }),
    };
    let collected: CiEvidence;
    try {
      collected = await ci.collect(unitSubject(workspace.path, verification.policy.commit));
    } catch (err) {
      return halted("checks_unavailable", errorMessage(err));
    }
    // A required CI check still running at the wait's end is the host's wait, never a NOT_RUN verdict on the change (ADR-095).
    if (collected.kind === "collected" && collected.missing.length > 0) return halted("checks_unavailable", `${collected.missing.join(", ")} did not finish on PR #${prNumber} within factory.ci_wait_minutes (${config.factory.ci_wait_minutes}): once ${collected.missing.length === 1 ? "it has" : "they have"}, recover with Repair environment, or raise the wait in Settings`);
  }
  // Auto-merge on: land the unit through the merge queue, which re-checks and certifies it and merges only a CERTIFIED revision.
  // Never for a unit with an exception: a person merges it (ADR-069 D3).
  if (verification && config.factory.auto_merge && config.factory.merge_queue === "local" && (!onHost || prNumber !== undefined) && registry.unit(unitId)?.state === "verifying" && inForce().size === 0) {
    const certifiedHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: workspace.path, encoding: "utf8", timeout: GIT_TIMEOUT_MS }).stdout.trim();
    // One unit at a time takes the merge step, so each rebases onto what the one before it merged; parallel units still build in parallel.
    const landed = await oneAtATime(mergeTurns, repoRoot, async (): Promise<{ readonly merged: MergeQueueOutcome } | { readonly failed: string; readonly reason: string }> => {
      // A git host's base moves as PRs merge there; rebase onto what the host has now, not the local copy.
      if (onHost) {
        const fetched = spawnSync("git", ["fetch", "-q", "origin", config.project.default_base], { cwd: workspace.path, encoding: "utf8", timeout: FETCH_TIMEOUT_MS });
        if (fetched.status !== 0) return { reason: "git_error", failed: `git fetch origin ${config.project.default_base} failed: ${(fetched.stderr || String(fetched.status)).trim()}` };
      }
      try {
        return { merged: await processMergeCandidate({
          candidates: [], mode: "local", base: onHost ? `origin/${config.project.default_base}` : config.project.default_base, gitImpl: config.project.git_host, repoRoot: workspace.path, consumerRoot: repoRoot,
          registry, writer: SCHEDULER_WRITER, evidence: mergeEvidencePort(verification, certifiedHead, ci, inspection ? { inspection, station: inspector!.station.id } : undefined), certifier: mergeCertifierPort(verification, ctx.verifierIdentity), fastForwardBase: !onHost,
          // A rebase conflict with what merged meanwhile gets one bounded attempt by the unit's builder; every gate then runs again.
          resolveConflict: conflictResolver({
            registry, runDir: run.runDir, unitId, title: issue.title, defaultBase: config.project.default_base, harness, policyDigest: ctx.policyDigest,
            ...(agent ? { agent } : {}), commitAuthor: config.factory.commit_author, writer: agent ? { kind: "harness", component: agent } : SCHEDULER_WRITER,
            timeoutMs: config.factory.timeout_minutes * 60_000, afterSession: handBack,
          }),
          resolveConflictTimeoutMs: config.factory.timeout_minutes * 60_000 + RESOLUTION_GRACE_MS,
          ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
        }, { unitId, rank: 0, worktree: workspace.path, branch: branch!, ...(prNumber !== undefined ? { prNumber } : {}) }) };
      } catch (err) {
        // A CI re-run that could not push or read the host fails the unit typed, never the whole pass.
        return { reason: failureModeOf(err) === "unclassified" ? "checks_unavailable" : failureModeOf(err), failed: errorMessage(err) };
      }
    });
    if ("failed" in landed) return halted(landed.reason, landed.failed);
    const merged = landed.merged;
    if (merged.kind === "halted") return done({ identifier: unitId, runId: run.runId, kind: "halted", reason: merged.reason, detail: merged.detail });
    const certification: Certification = merged.kind === "merged" ? { kind: "decided", verdict: "CERTIFIED" } : merged.kind === "not_certified" ? { kind: "decided", verdict: merged.verdict } : { kind: "error", failure_mode: "merge.not_processed", detail: `the merge queue ${merged.kind === "skipped" ? `skipped a unit in ${merged.state}` : `answered ${merged.kind}`}` };
    if (heldNotCertified(certification)) {
      // No git host, so no pull request to merge it from: a person may review and merge it here, never told it failed (ADR-110, ADR-112).
      const mergeHere = config.project.git_host === "none";
      // The first change, made on a base with no code while nothing is required yet.
      const firstChange = mergeHere && config.certify.required_gates.length === 0 && onNewProject(repoRoot);
      return halted("not_certified", firstChange ? firstChangeDetail(run.runDir, unitId) : notCertifiedDetail(run.runDir, unitId, certification, ctx.trusted instanceof PolicyResolutionError ? [] : ctx.trusted.config.packs ?? [], config.project.git_host, repoRoot), firstChange, mergeHere);
    }
    return done({ identifier: unitId, runId: run.runId, kind: "verifying", attempts: unitOutcome?.attempts ?? 0, certification, ...(merged.kind === "merged" ? { merged: merged.commit } : {}) });
  }
  const certification = verification
    ? await certifyUnit(verification, ctx.verifierIdentity)
    : ctx.trusted instanceof PolicyResolutionError
      ? { kind: "skipped" as const, failure_mode: ctx.trusted.failure_mode, detail: ctx.trusted.message }
      : { kind: "skipped" as const, failure_mode: "certify.no_work", detail: "the none agent changes nothing, so there is nothing to certify" };
  // Held only by checks a person may merge past: it waits for their merge, which a later pass sees (ADR-069 D6).
  if (heldNotCertified(certification) && onlyExcepted(run.runDir, unitId, inForce())) return done({ identifier: unitId, runId: run.runId, kind: "verifying", attempts: unitOutcome?.attempts ?? 0, certification });
  // Nothing further happens to a unit the certifier did not certify: it halts with a recovery instead of waiting for ever.
  if (heldNotCertified(certification)) {
      // No git host, so no pull request to merge it from: a person may review and merge it here, never told it failed (ADR-110, ADR-112).
      const mergeHere = config.project.git_host === "none";
      // The first change, made on a base with no code while nothing is required yet.
      const firstChange = mergeHere && config.certify.required_gates.length === 0 && onNewProject(repoRoot);
      return halted("not_certified", firstChange ? firstChangeDetail(run.runDir, unitId) : notCertifiedDetail(run.runDir, unitId, certification, ctx.trusted instanceof PolicyResolutionError ? [] : ctx.trusted.config.packs ?? [], config.project.git_host, repoRoot), firstChange, mergeHere);
    }
  // Certification did not run on what an agent built: no pass is working on it, so it stops now, as the next pass would stop it (strandedHalt), instead of reading as verifying until then.
  if (verification && "failure_mode" in certification) return halted("stalled", `${unitId} was left verifying with no certification (${certification.failure_mode}: ${certification.detail}); resume it to certify it again`);
  return done({ identifier: unitId, runId: run.runId, kind: "verifying", attempts: unitOutcome?.attempts ?? 0, certification });
}

}
/**
 * Publishes a unit's certificate on its commit as `terafactory/certify` (a
 * Check Run, or a commit status where the token cannot create one). A host
 * failure is reported like a failed status write-back; it never changes the verdict.
 */
async function publishCertificate(ctx: DispatchContext, worktree: string, unitId: string, certificate: Certificate): Promise<void> {
  try {
    await publishCheckRun({ repoRoot: worktree, gitHost: ctx.config.project.git_host, certificate, ...(ctx.opts.terafactoryRoot !== undefined ? { adapterRoot: ctx.opts.terafactoryRoot } : {}) });
  } catch (err) {
    ctx.writebackErrors.push({ identifier: unitId, message: `terafactory/certify was not published: ${errorMessage(err)}` });
  }
}

/**
 * Commits a unit's certificate, its statement and evidence, and the unit's
 * provenance records to the records branch and pushes it. A
 * failure is reported like a failed write-back; it never changes the verdict.
 */
async function publishUnitRecords(ctx: DispatchContext, repoRoot: string, runDir: string, unitId: string, certificate: Certificate): Promise<void> {
  try {
    await publishRecords({
      repoRoot, branch: ctx.config.factory.records_branch, gitHost: ctx.config.project.git_host,
      files: certificateRecords(repoRoot, certificate, { runDir, unitId }),
      message: `${unitId}: ${certificate.verdict} ${certificate.certificate_id} for ${certificate.subject.commit}`,
      ...(ctx.opts.terafactoryRoot !== undefined ? { terafactoryRoot: ctx.opts.terafactoryRoot } : {}), ...(ctx.opts.env !== undefined ? { env: ctx.opts.env } : {}),
    });
  } catch (err) {
    ctx.writebackErrors.push({ identifier: unitId, message: `the records branch was not updated: ${errorMessage(err)}` });
  }
}

/** Whether the unit's latest state change was a recovery re-entering it (cli/src/loop/recovery.ts writes as component "recovery"). */
function reenteredByRecovery(runDir: string, unitId: string): boolean {
  const changes = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId && e.type === "unit.state_changed");
  return changes.at(-1)?.actor.id === "recovery";
}

/** The question the unit's last HALT asks, when its builder stopped for an answer. */
function haltQuestion(registry: RunRegistry, unitId: string): Question | undefined {
  return (registry.unitEvents(unitId).filter((e) => e.type === "unit.halted").at(-1)?.payload as { question?: Question } | undefined)?.question;
}

/** Whether a person signed a control for the unit since its last HALT. */
function signedSinceHalt(runDir: string, unitId: string): boolean {
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  const halted = events.map((e) => e.type).lastIndexOf("unit.halted");
  return events.slice(halted + 1).some((e) => e.type === "operator_action" && (e.payload as { action?: unknown }).action === "sign_control");
}

/** The code of the unit's last HALT, or undefined when it never halted. */
function lastHaltCode(runDir: string, unitId: string): string | undefined {
  const halts = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId && e.type === "unit.halted");
  const code = (halts.at(-1)?.payload as { halt_code?: unknown } | undefined)?.halt_code;
  return typeof code === "string" ? code : undefined;
}

/** The gates the unit was filed to fix on the default branch (intake.fix_filed on any run). */
function fixedGates(repoRoot: string, unitId: string): string[] {
  return [...new Set(loadFactoryEvents(repoRoot).filter((e) => e.type === "intake.fix_filed" && (e.payload as { fix?: unknown }).fix === unitId).map((e) => String((e.payload as { gate: unknown }).gate)))];
}

/** Per unit, the fixes of its effective baseline exceptions. */
function fixesGrantedPast(repoRoot: string): ReadonlyMap<string, ReadonlySet<string>> {
  const fixes = new Map<string, Set<string>>();
  for (const e of loadFactoryEvents(repoRoot)) {
    const g = e.payload as { effective?: boolean; fix?: string };
    if (e.type !== "certify.exception_granted" || !e.unit_id || g.effective !== true || !g.fix) continue;
    fixes.set(e.unit_id, (fixes.get(e.unit_id) ?? new Set()).add(g.fix));
  }
  return fixes;
}

// A card names at most this many tickets ahead of or blocking a unit; the rest are a count.
const MAX_NAMED = 20;
const firstNames = (ids: readonly string[]): NonNullable<PayloadUnitWaiting["ahead"]> => ids.slice(0, MAX_NAMED) as NonNullable<PayloadUnitWaiting["ahead"]>;

/**
 * Records why a unit on the floor has not started, only when it
 * changed since the last record, so a pass every 30 s adds nothing while
 * nothing moves. A ticket not taken in yet has no card and no record; a
 * record that fails is logged and never fails the pass.
 */
function waitingRecorder(repoRoot: string): (unitId: string, waiting: PayloadUnitWaiting) => void {
  const units = projectFactoryState(loadFactoryEvents(repoRoot), { now: new Date() }).units;
  const last = new Map(Object.entries(units).map(([id, u]) => [id, JSON.stringify(u.waiting ?? null)]));
  return (unitId, waiting) => {
    const unit = units[unitId];
    if (!unit || (unit.state !== "queued" && unit.state !== "planned") || last.get(unitId) === JSON.stringify(waiting)) return;
    try {
      RunRegistry.resume(join(runtimeDir(repoRoot), "runs", unit.run_id)).recordUnitEvent(unitId, "unit.waiting", waiting, SCHEDULER_WRITER);
      last.set(unitId, JSON.stringify(waiting));
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ event: "loop.waiting_unrecorded", unit_id: unitId, detail: redactText(errorMessage(err)) })}\n`);
    }
  };
}

/** The HALT for a ticket whose dispatch threw an error about it alone (factory/guardrails.md). */
const DISPATCH_FAILED = "dispatch_failed";

/**
 * Halts a ticket whose dispatch threw: a halt-log entry naming the
 * cause, and the unit halted dispatch_failed when its run exists, so later
 * passes skip it until a recovery. Never throws: recording that fails too is
 * logged, and the ticket still counts as halted for this pass.
 */
function haltFailedDispatch(repoRoot: string, unitId: string, err: unknown): { readonly result: UnitResult; readonly registry?: RunRegistry } {
  const detail = redactText(`${failureModeOf(err)}: ${errorMessage(err)}`);
  const unit = projectFactoryState(loadFactoryEvents(repoRoot), { now: new Date() }).units[unitId];
  let registry: RunRegistry | undefined;
  try {
    registry = unit ? RunRegistry.resume(join(runtimeDir(repoRoot), "runs", unit.run_id)) : undefined;
    writeHaltLogEntry(repoRoot, { failureMode: DISPATCH_FAILED, traceId: registry?.runTraceId ?? newTraceId(), context: { ...(unit ? { run_id: unit.run_id } : {}), unit_id: unitId, detail } });
    if (registry && unit && !HALT_KEEPS.has(unit.state)) registry.recordHalt(unitId, { code: DISPATCH_FAILED }, SCHEDULER_WRITER);
  } catch (recordErr) {
    process.stderr.write(`${JSON.stringify({ event: "loop.dispatch_halt_unrecorded", failure_mode: DISPATCH_FAILED, unit_id: unitId, detail: redactText(errorMessage(recordErr)) })}\n`);
  }
  return { result: { identifier: unitId, runId: unit?.run_id ?? "", kind: "halted", reason: DISPATCH_FAILED, detail }, ...(registry ? { registry } : {}) };
}

// A unit already stopped or ended keeps that state; only one still in progress is halted.
const HALT_KEEPS: ReadonlySet<string> = new Set(["halted", "superseded", "released"]);

/** Whether the unit's last verdict was held only by failing checks it has an exception in force for. */
function onlyExcepted(runDir: string, unitId: string, inForce: ReadonlyMap<string, InForce>): boolean {
  const decided = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId && e.type === "certify.decided").at(-1);
  const reasons = (decided?.payload as { reasons?: { kind?: string; gate_id?: string }[] } | undefined)?.reasons ?? [];
  return reasons.length > 0 && reasons.every((r) => r.kind === "gate_fail" && r.gate_id !== undefined && inForce.has(r.gate_id));
}

/** A verdict that will not change by itself: decided, and not CERTIFIED. */
function heldNotCertified(c: Certification | { readonly kind: "skipped" }): c is { readonly kind: "decided"; readonly verdict: CertificateVerdict } {
  return c.kind === "decided" && c.verdict !== "CERTIFIED";
}

/** The verdict and the certifier's reason kinds, in words the andon card can show. */
/** The criterion a project's first change carries while no check is required (R4): the CI the checks will come from. */
export function firstChangeCriterion(unitId: string, defaultBranch: string, check = "NOT_ASSESSED"): string {
  return `Acceptance criteria (the first change, added by terafactory: this project has no checks yet):\n${unitId}-AC-CI: given a pull request into ${defaultBranch}, when the repository's CI runs, then it installs the project and runs its linter, its type checker where the stack has one, and its tests (check: ${check}).`;
}

/** A new project's first change held (ADR-112): what its checks left unproven, in words, and its one step, its merge. */
function firstChangeDetail(runDir: string, unitId: string): string {
  const decided = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId && e.type === "certify.decided").at(-1);
  const reasons = (decided?.payload as { reasons?: { kind?: string; ac_id?: string; gate_id?: string }[] } | undefined)?.reasons ?? [];
  const open = [...new Set(reasons.flatMap((r) => (r.ac_id ? [r.ac_id] : r.gate_id && r.kind !== "no_required_gates" ? [r.gate_id] : [])))];
  const what = reasons.some((r) => r.kind === "no_required_gates") ? "no check existed yet to certify it" : open.length > 0 ? `its independent checks did not prove ${open.join(", ")} yet` : "it is not certified yet";
  return `first change: ${what}; review it and press Merge the first change, then apply the checks the environment proof finds in it, and later changes are certified on them`;
}

function notCertifiedDetail(runDir: string, unitId: string, c: { readonly verdict: CertificateVerdict }, packs: readonly LoadedPack[] = [], gitHost = "github", repoRoot?: string): string {
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  const decided = events.filter((e) => e.type === "certify.decided").at(-1);
  const all = (decided?.payload as { reasons?: { kind?: string; gate_id?: string; control_id?: string; ac_id?: string }[] } | undefined)?.reasons ?? [];
  const kinds = all.map((r) => r.kind);
  // A project's first change: nothing could certify it, since no check existed yet; a person merges it (R4).
  if (kinds.includes("no_required_gates")) {
    return gitHost === "none"
      ? "first change: no checks existed yet, so nothing could certify it; review it and press Merge the first change, then apply the checks the environment proof finds in it, and later changes are certified on them"
      : "first change: no checks existed yet, so nothing could certify it; review and merge it yourself, then choose the checks its CI runs in Settings, and later changes are certified on them";
  }
  // What a person does, said plainly: who signs which control, and approving the criteria the inspector drafted.
  // A control its documents hold says which document and what it needs, never only that it is not proven.
  const documents = repoRoot !== undefined ? documentsHolding(repoRoot, runDir, unitId, packs) : { pending: [], only: false };
  if (documents.only) return `built and checked, waiting for its compliance documents: ${[...new Set(documents.pending.map((d) => d.words))].join("; ")}; then press Check again`;
  const waits: string[] = [];
  for (const r of all.filter((x) => x.kind === "control_not_proven" && x.control_id)) {
    const needs = packs.flatMap((p) => p.controls).find((ctl) => ctl.control_id === r.control_id)?.proven_by.attestations ?? [];
    const document = documents.pending.filter((d) => d.control_id === r.control_id).map((d) => d.words);
    waits.push(needs.length > 0
      ? `${r.control_id} needs ${needs.map((a) => `${a.rule_id} signed by a ${a.role}`).join(" and ")}: sign it on the unit's page, which resumes the unit`
      : document.length > 0 ? document.join("; ") : `${r.control_id} is not proven`);
  }
  const inspection = keptInspection(runDir, unitId);
  const held = inspection?.kind === "written" && inspection.drafted && all.some((r) => r.kind === "criterion_check_inconclusive" && isHoldoutGate(r.gate_id ?? ""))
    && !events.some((e) => e.type === "operator_action" && (e.payload as { action?: string; target?: string }).action === "approve_criteria" && (e.payload as { target?: string }).target === `${unitId}:${draftedCriteriaDigest(inspection)}`);
  if (held) waits.push("the criteria the inspector drafted wait for a Product Owner or Engineering Lead to approve them on the unit's page, which checks the unit again");
  const rest = all.filter((r) => r.kind !== "control_not_proven" && !(held && r.kind === "criterion_check_inconclusive" && isHoldoutGate(r.gate_id ?? ""))).map((r) => (r.gate_id ? `${r.kind} (${r.gate_id})` : r.kind ?? ""));
  if (waits.length > 0 && rest.length === 0) return `waiting for approval: ${waits.join("; ")}`;
  // Only the hidden tests are unsettled: the change is delivered for review, said as such (ADR-097).
  const proofReasons = all.filter((r) => r.kind !== "control_not_proven");
  if (waits.length === 0 && proofReasons.length > 0 && proofReasons.every((r) => isHoldoutGate(r.gate_id ?? ""))) {
    const pr = (events.filter((e) => e.type === "unit.pr_opened").at(-1)?.payload as { pr_number?: number } | undefined)?.pr_number;
    const named = (kind: string): string[] => [...new Set(proofReasons.filter((r) => r.kind === kind && r.ac_id).map((r) => r.ac_id!))];
    const failing = named("criterion_check_fail");
    const unsettled = [...named("criterion_check_inconclusive"), ...named("criterion_check_not_run")].filter((a) => !failing.includes(a));
    const said = [failing.length > 0 ? `still fail on ${failing.join(", ")}` : "", unsettled.length > 0 ? `could not settle ${unsettled.join(", ")}` : ""].filter(Boolean).join(" and ") || "did not pass";
    return `ready for review${pr !== undefined ? ` in PR #${pr}` : ""}: the project's own checks passed, but the independent tests ${said}, so it is not certified. Review and merge it yourself, or correct the input to have it built again`;
  }
  const reasons = [...new Set([...rest, ...waits])];
  return `certification came back ${c.verdict}${reasons.length > 0 ? `: ${reasons.join(", ")}` : ""}; nothing will change it without a recovery`;
}

/**
 * Why a unit found mid-station at dispatch has no pass at work on it, or
 * null when it is where it should be: a unit the none agent left verifying
 * (nothing to certify) waits there by design.
 */
function strandedHalt(runDir: string, unitId: string, state: string): { readonly code: string; readonly detail: string } | null {
  if (state === "planned" || state === "building") return { code: "stalled", detail: `${unitId} was left ${state} by a pass that ended without finishing it; no loop is working on it` };
  if (state !== "verifying") return null;
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  const decided = events.filter((e) => e.type === "certify.decided").at(-1);
  const verdict = (decided?.payload as { verdict?: CertificateVerdict } | undefined)?.verdict;
  if (verdict !== undefined && verdict !== "CERTIFIED") return { code: "not_certified", detail: notCertifiedDetail(runDir, unitId, { verdict }) };
  const lastAttempt = events.filter((e) => e.type === "attempt.finished").at(-1);
  if (verdict === undefined && lastAttempt !== undefined && lastAttempt.actor.id !== "none") return { code: "stalled", detail: `${unitId} was left verifying with no certification; no loop is working on it` };
  return null;
}

const LEARN_WRITER = { kind: "system", component: "learn" } as const;

export interface LearnFailure {
  readonly identifier: string;
  readonly failure_mode: string;
  readonly detail: string;
}

/**
 * The learn exit phase for one terminal outcome (FR-LEARN-01): a redacted,
 * validated delta or a typed failure — recorded as learn.delta_written /
 * learn.failed on the unit when its registry exists. Never throws.
 */
function learn(repoRoot: string, identifier: string, delta: RunDelta, registry?: RunRegistry, rejectedLesson?: string): LearnFailure | undefined {
  const result = recordLearning({ consumerRoot: repoRoot, delta });
  const base = { workflow: delta.workflow, terminal_outcome: delta.outcome };
  // A lesson the builder left that cannot be recorded is said, typed, while the outcome's own delta still is.
  if (rejectedLesson) {
    try {
      registry?.recordUnitEvent(identifier, "learn.failed", { ...base, failure_mode: "learn.lesson_rejected", detail: redactText(rejectedLesson) }, LEARN_WRITER);
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ event: "learn.event_unrecorded", failure_mode: failureModeOf(err), unit_id: identifier, detail: redactText(errorMessage(err)) })}\n`);
    }
  }
  // The lesson is in AGENTS.memory.md either way; a run that cannot be written only loses the event saying so.
  const record = (write: () => void): void => {
    try {
      write();
    } catch (err) {
      process.stderr.write(`${JSON.stringify({ event: "learn.event_unrecorded", failure_mode: failureModeOf(err), unit_id: identifier, detail: redactText(errorMessage(err)) })}\n`);
    }
  };
  if (result.kind === "recorded") {
    record(() => registry?.recordUnitEvent(identifier, "learn.delta_written", { ...base, entry_heading: result.entryHeading }, LEARN_WRITER));
    return undefined;
  }
  record(() => registry?.recordUnitEvent(identifier, "learn.failed", { ...base, failure_mode: result.failure_mode, detail: result.detail }, LEARN_WRITER));
  return { identifier, failure_mode: result.failure_mode, detail: result.detail };
}

/** terafactory's notes on the platform (ADR-090), else AGENTS.md as the base revision holds it, read through git alone; empty when there are none. */
function baseAgentsMd(repoRoot: string, base: string): string {
  const notes = readAgentNotes(repoRoot);
  if (notes !== null) return notes;
  try {
    return gitTreeView(repoRoot, base).read("AGENTS.md");
  } catch {
    return "";
  }
}

/** terafactory's narrative file as the base revision holds it, read through git alone; empty when the base has none. */
function baseNarrativeFile(repoRoot: string, base: string): string {
  try {
    return gitTreeView(repoRoot, base).read(NARRATIVE_FILE);
  } catch {
    return "";
  }
}

/** The unit's delta, with the builder's own lesson under its outcome when it left one. */
function unitDelta(result: Exclude<UnitResult, { kind: "skipped" }>, traceId: string, agentDidNoWork: boolean, lesson?: string): RunDelta {
  const delta = unitOutcomeDelta(result, traceId, agentDidNoWork);
  return lesson ? { ...delta, notes: `${delta.notes ?? ""}\nLesson from the builder: ${lesson}`.trimStart() } : delta;
}

function unitOutcomeDelta(result: Exclude<UnitResult, { kind: "skipped" }>, traceId: string, agentDidNoWork: boolean): RunDelta {
  const base = { workflow: "unit", traceId, date: new Date().toISOString().slice(0, 10), station: "builder" };
  // Merged, but never certified: the lesson says which checks a person merged past.
  if (result.kind === "merged_with_exception") return { ...base, outcome: "FAIL", failureMode: "merged_with_exception", notes: `${result.identifier}: merged${result.mergedBy ? ` by ${result.mergedBy}` : ""} past ${result.gates.join(", ")}, which the default branch already failed, under an exception; never certified.` };
  if (result.kind === "halted") return { ...base, outcome: "HALT", failureMode: result.reason, ...(result.machine ? { machine: true } : {}), notes: `${result.identifier}: halted — ${result.detail}` };
  if (result.kind === "triaged") return { ...base, outcome: "NOT_RUN", notes: `${result.identifier}: the description read as ${result.reading === "research" ? "a question to research" : "too unclear to plan"}; nothing was planned.` };
  if (result.kind === "decomposed") return { ...base, outcome: "PASS", notes: `${result.identifier}: too large for one change; split into ${result.children.join(", ")}.` };
  // The none agent reaches verifying without building anything; that is not a pass.
  if (agentDidNoWork) return { ...base, outcome: "NOT_RUN", notes: `${result.identifier}: reached verifying with the none agent, which changes nothing.` };
  const c = result.certification;
  if (c.kind === "decided" && c.verdict === "CERTIFIED") return { ...base, outcome: "PASS", notes: `${result.identifier}: certified after ${result.attempts} attempt(s).` };
  // Built but not certified is not a pass: the lesson names why.
  const failureMode = c.kind === "decided" ? `certify.${c.verdict.toLowerCase()}` : c.failure_mode;
  const why = c.kind === "decided" ? c.verdict : c.detail;
  return { ...base, outcome: "FAIL", failureMode, notes: `${result.identifier}: reached verifying in ${result.attempts} attempt(s), not certified — ${why}` };
}

/**
 * One pass of the loop over the tracker's dispatchable tickets, up to
 * `factory.max_concurrent` at a time. Each ticket ends `verifying`
 * (built, published, checks passed), `halted` with a typed code and a
 * halt-log entry, or `skipped` (already dispatched by an earlier pass —
 * intake is idempotent). Every non-skipped ticket — and any whose dispatch
 * throws — runs the learn exit phase; a learn failure is reported in
 * `learnFailures` and as a learn.failed event, never silently. Throws OrchestratorConfigError for configuration the pass cannot
 * run with, and MissingWorkflowFileError when WORKFLOW.md is absent.
 */
/**
 * The independent read-only session an extension may ask (rules derived blind, for one): the
 * inspector station's agent (else the builder's), read-only, at the base
 * revision, in a docker sandbox when the unit's runner sandboxes its sessions,
 * on this host when it runs them here; none where its runner's kind has no
 * sandbox for a read-only session.
 */
function readOnlyAsker(config: LoadedConfig, workflow: WorkflowDefinition, repoRoot: string, placed: { readonly kind: RunnerKind; readonly runner: RunnerConfig } | undefined, env: NodeJS.ProcessEnv): AskReadOnly {
  const agent = config.factory.stations.find((s) => s.role === "inspector")?.harness ?? builderStation(config).harness;
  return async (prompt) => {
    if (agent === "none" || (agent as string) === "auto") return { ok: false, detail: "no agent is chosen for the inspector" };
    if (placed && placed.kind !== "local" && placed.kind !== "docker") return { ok: false, detail: `the ${placed.kind} runner has no sandbox for a read-only session` };
    const box = placed?.kind === "docker" ? dockerSessionSandbox(repoRoot, placed.runner, "docker", env) : undefined;
    const station = { ...builderStation(config), harness: agent, autonomy: "low" as const, allowed_commands: [] };
    const session = readOnlySession((live) => harnessFor(config, workflow, repoRoot, live, station), agent, config.project.default_base, box);
    return askReadOnly(repoRoot, "rules-inspection", "derive the rules blind", prompt, session);
  };
}

export async function runOnce(opts: RunOnceOptions): Promise<RunOnceSummary> {
  // A tampered audit trail stops the line before anything new is recorded on top of it.
  assertAuditChainsIntact(opts.repoRoot);
  const config = await loadConfig(opts.repoRoot, opts.terafactoryRoot ?? defaultTerafactoryRoot());
  // A saved credential that has spent its monthly limit sets its agent aside like a vendor's limit.
  enforceCredentialLimits(opts.repoRoot, new Date(), opts.agentSpend);
  // A unit a pass of the factory left stalled is the factory's to pick up again, once (ADR-097).
  resumeStalledOnce(opts.repoRoot);
  // The Executives' weekly summary, at most once a week; it never holds up the pass.
  await sendWeeklySummary(opts, config);
  const workflow = loadWorkflow(managedFilePath(opts.repoRoot, "WORKFLOW.md"));
  const trackerConfig = trackerConfigFrom(workflow);
  statusMapFrom(workflow); // a bad status_map is a configuration error before any ticket is touched
  const project = trackerFor(config, workflow, opts.repoRoot, opts.env, opts.terafactoryRoot);
  // The factory's own work (work started on the floor) is read beside the tracker (ADR-104 §2).
  const tracker = { adapter: new WithFactoryQueue(opts.repoRoot, project.adapter), kind: project.kind };
  const live: LiveUnits = new Map();
  const admission = opts.admission ?? new LineAdmission();
  // Resolved once per pass: every session gets the same providers, and each unit is told which it lacks.
  const context = resolveContextProviders(config.context.providers, opts.env ?? process.env);
  const auto = config.factory.harness === "auto";
  const fixed = auto ? undefined : opts.harness ?? opts.agents?.[config.factory.harness] ?? harnessFor(config, workflow, opts.repoRoot, live, undefined, context.available);
  // harness: auto builds one client per candidate up front, so a candidate without an agent command fails the pass before any ticket.
  const routed = new Map<string, HarnessClient>();
  if (auto) {
    if (config.routing.candidates.length === 0) throw new OrchestratorConfigError("factory.harness: auto needs routing.candidates — the agents routing may choose, in policy order");
    for (const id of config.routing.candidates) routed.set(id, opts.harness ?? opts.agents?.[candidateAgent(id)] ?? harnessFor(config, workflow, opts.repoRoot, live, candidateStation(builderStation(config), id), context.available));
  }
  // A routed unit's client is its candidate's: the agent, and the model and effort the candidate names.
  const clientFor = (candidate: string): HarnessClient => fixed ?? routed.get(candidate)!;
  // An agent a ticket is handed to at a usage limit, built once per pass and station.
  const fallbackClients = new Map<string, HarnessClient>();
  const fallbackClient = (agent: string, station: "builder" | "inspector"): HarnessClient => {
    const key = `${station}:${agent}`;
    const inspectorStation = config.factory.stations.find((st) => st.role === "inspector");
    const made = fallbackClients.get(key) ?? opts.agents?.[agent] ?? (station === "inspector" && inspectorStation
      ? harnessFor(config, workflow, opts.repoRoot, inspectorLive, handedTo(inspectorStation, agent), context.available)
      : harnessFor(config, workflow, opts.repoRoot, live, candidateStation(handedTo(builderStation(config), agent), agent), context.available));
    fallbackClients.set(key, made);
    return made;
  };
  const inspectorStation = config.factory.stations.find((s) => s.role === "inspector");
  // Each inspection registers here while its session runs, to count what its agent does against its budget.
  const inspectorLive: LiveUnits = new Map();
  const backlogTracker = {
    kind: tracker.kind, kanbanPath: kanbanPathOf(workflow), backlogStates: [], activeState: trackerConfig.active_states[0] ?? "",
    ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
  };
  // A reply on the ticket after the agent's questions is their answer: the unit is planned again and taken in this pass, its ticket read after it.
  const replies = await takeTicketAnswers({
    consumerRoot: opts.repoRoot, trackerImpl: config.project.tracker, tracker: backlogTracker,
    ...(factoryAccount(config) !== undefined ? { factoryAccount: factoryAccount(config)! } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
  });
  const candidates = await tracker.adapter.fetchIssuesByStates(trackerConfig.active_states);
  // A ticket another pass is working is not this pass's to take, wait on or call stranded.
  // Two projects may share one tracker: an extension can hold a ticket that is the other line's (ADR-107).
  const dispatchable = selectDispatchable({ candidates, running: new Map(), claimed: new Set(admission.inFlight), tracker: trackerConfig, agent: { max_concurrent_agents: Number.MAX_SAFE_INTEGER } }).filter((i) => !admission.has(i.identifier) && !extensions.holds({ identifier: i.identifier, description: i.description ?? "" }, config));

  // Read once per pass from a ref the units cannot change: the remote's default branch, or the local base when there is no remote.
  const trusted = await resolveTrustedPolicy({
    repoRoot: opts.repoRoot,
    localBaseBranch: config.project.default_base,
    ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
  }).catch((err: unknown) => {
    if (err instanceof PolicyResolutionError) return err;
    throw err;
  });
  const ctx: DispatchContext = {
    opts, config, workflow, trackerKind: tracker.kind, clientFor, policyDigest: policyDigestOf(config), trusted,
    // The factory certifying its own units; recorded as self-certified (label.ts).
    verifierIdentity: `terafactory@${hostname()}`,
    deliveryId: `run-once:${new Date().toISOString()}`, writebackErrors: [], live,
    slots: admission.slotsFor({ perStation: config.factory.wip_limits.per_station, perHarness: config.factory.wip_limits.per_harness, perRunner: config.runner.max_concurrent }),
    fallbackClient,
    ...(opts.runners ? { runners: opts.runners } : {}),
    ...(inspectorStation ? { inspector: { station: inspectorStation, live: inspectorLive, client: typeof opts.inspectorHarness === "function" ? opts.inspectorHarness(inspectorLive) : opts.inspectorHarness ?? harnessFor(config, workflow, opts.repoRoot, inspectorLive, inspectorStation, context.available) } } : {}),
    context,
  };
  // A unit from the factory's queue writes its status back to the queue, as a kanban.md unit does.
  const queued = queuedIds(opts.repoRoot);
  const queueCtx: DispatchContext = { ...ctx, trackerKind: "kanban", workflow: queueWorkflow(workflow), project: { trackerKind: ctx.trackerKind, workflow } };
  const ctxFor = (id: string): DispatchContext => (queued.has(id) ? queueCtx : ctx);
  const learnFailures: LearnFailure[] = [];
  const notifyFailures: { identifier: string; reason: string }[] = [];
  const waiting: { identifier: string; blockedBy: readonly string[] }[] = [];
  // Before any ticket is taken: what was merged or closed outside the factory since the last pass, so the tickets it blocks start now.
  endForeignUnits(opts.repoRoot, config);
  // A checkout with no lessons yet takes the records branch's (ADR-082).
  seedLessons(opts.repoRoot, config.factory.records_branch);
  const outside = await followOutsideMerges(opts, config, workflow, tracker.kind, ctx.writebackErrors, learnFailures, notifyFailures, admission);
  ctx.writebackErrors.push(...replies.errors);
  // While a required check's fix is open, tickets not started wait on it instead of halting on a red base (R2).
  const heldByFix = await linkWaitingOnFixes(opts.repoRoot, dispatchable, config.certify.required_gates, config.project.default_base, backlogTracker);
  for (const message of heldByFix.refused) ctx.writebackErrors.push({ identifier: message.split(":")[0]!, message });
  const blockers = waitingOnBlockers(opts.repoRoot, config, dispatchable, trackerConfig.terminal_states);
  const unblocked = dispatchable.filter((issue) => {
    const onFix = heldByFix.waiting.get(issue.identifier);
    if (onFix) {
      waiting.push({ identifier: issue.identifier, blockedBy: onFix });
      return false;
    }
    const blockedBy = blockers.get(issue.identifier);
    if (blockedBy) waiting.push({ identifier: issue.identifier, blockedBy });
    return !blockedBy;
  });
  // Why each ticket on the floor has not started yet, said on its card.
  const note = waitingRecorder(opts.repoRoot);
  for (const w of waiting) note(w.identifier, { reason: heldByFix.waiting.has(w.identifier) ? "fix" : "blocker", on: firstNames(w.blockedBy) });
  const unitStates = projectFactoryState(loadFactoryEvents(opts.repoRoot), { now: new Date() }).units;
  // Tickets that change the same code wait for each other, beyond the tracker's links (ADR-094).
  const overlaps = ticketOverlaps(opts.repoRoot, config.project.default_base, unblocked, unitStates);
  for (const [id, o] of overlaps) note(id, { reason: "overlap", on: firstNames(o.on), paths: o.paths.slice(0, MAX_OVERLAP_PATHS) as NonNullable<PayloadUnitWaiting["paths"]> });
  const ready = unblocked.filter((issue) => !overlaps.has(issue.identifier));
  const queue = ready.map((i) => i.identifier).filter((id) => { const s = unitStates[id]?.state; return s === undefined || s === "queued" || s === "planned"; });
  let started = 0;
  // The tickets not started yet, in the order the pass takes them: position 1 is next.
  const noteQueue = (): void => queue.slice(started).forEach((id, i) => note(id, { reason: "queued", position: i + 1, ahead: firstNames(queue.slice(started, started + i)) }));
  noteQueue();
  // Taken now, before any waits for a slot, so the line's next poll leaves them to this pass.
  const taken = ready.filter((issue) => admission.claim(issue.identifier));
  opts.onAdmitted?.();
  const work = async (issue: Issue): Promise<UnitResult> => {
    let d: Dispatched;
    if (queue.indexOf(issue.identifier) >= started) {
      started = queue.indexOf(issue.identifier) + 1;
      noteQueue();
    }
    try {
      d = await dispatchIssue(ctxFor(issue.identifier), issue);
    } catch (err) {
      const failureMode = failureModeOf(err);
      // Not about one ticket: no ticket can be worked, so the pass stops, after learning from this one.
      if (err instanceof OrchestratorConfigError || err instanceof AuditChainBrokenError) {
        learn(opts.repoRoot, issue.identifier, { workflow: "unit", traceId: newTraceId(), date: new Date().toISOString().slice(0, 10), outcome: "HALT", failureMode, notes: `${issue.identifier}: dispatch aborted — ${errorMessage(err)}` });
        throw err;
      }
      // About this ticket only: it halts with a recovery, and the pass goes on to the others.
      const failed = haltFailedDispatch(opts.repoRoot, issue.identifier, err);
      if (!failed.registry) {
        learn(opts.repoRoot, issue.identifier, { workflow: "unit", traceId: newTraceId(), date: new Date().toISOString().slice(0, 10), outcome: "HALT", failureMode: DISPATCH_FAILED, notes: `${issue.identifier}: ${failed.result.kind === "halted" ? failed.result.detail : failureMode}` });
        return failed.result;
      }
      d = { result: failed.result, traceId: failed.registry.runTraceId, registry: failed.registry };
    }
    if (d.result.kind !== "skipped") {
      try {
        // The end-of-run report: on the ticket without evidence ids or the agent's words, on the PR with both.
        const report = buildReport(opts.repoRoot, join(runtimeDir(opts.repoRoot), "runs", d.registry.run.run_id), issue.identifier, d.registry.unitEvents(issue.identifier));
        const floorUrl = config.floor.public_url ? `${config.floor.public_url.replace(/\/+$/, "")}/units/${encodeURIComponent(issue.identifier)}` : undefined;
        const links = floorUrl ? { floorUrl } : {};
        await writeStatus(ctxFor(issue.identifier), d.registry, issue, {
          ...(d.result.kind === "halted" ? { haltCode: d.result.reason } : {}),
          // The change is merged: the ticket is done, as for a released unit (ADR-069 D6).
          ...(d.result.kind === "merged_with_exception" ? { trackerState: "released" as const } : d.result.kind === "verifying" && d.result.merged !== undefined ? { trackerState: "merged" as const } : {}), ...(d.branch !== undefined ? { branch: d.branch } : {}), ...(d.prUrl !== undefined ? { prUrl: d.prUrl } : {}),
          report: renderReportMarkdown(reportFor(report, { evidenceIds: false, agentSummary: false }), links),
        });
        const prError = await publishReportToPr({
          gitImpl: config.project.git_host, repoRoot: opts.repoRoot, identifier: issue.identifier, events: d.registry.unitEvents(issue.identifier),
          report: renderReportMarkdown(reportFor(report, { evidenceIds: true, agentSummary: true }), links),
          ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
        });
        if (prError) ctx.writebackErrors.push({ identifier: issue.identifier, message: prError });
      } catch (err) {
        // The report and write-back tell people about the outcome; failing them never undoes it or stops the pass.
        ctx.writebackErrors.push({ identifier: issue.identifier, message: `the end-of-run report was not written back: ${redactText(errorMessage(err))}` });
      }
      const failure = learn(opts.repoRoot, d.result.identifier, unitDelta(d.result, d.traceId, fixed?.doesNoWork === true, d.lesson?.kind === "lesson" ? d.lesson.text : undefined), d.registry, d.lesson?.kind === "rejected" ? d.lesson.detail : undefined);
      if (failure) learnFailures.push(failure);
      // A stop for an answer puts its questions on the ticket, once; the pass never waits for the reply.
      const question = d.result.kind === "halted" ? haltQuestion(d.registry, issue.identifier) : undefined;
      // The factory's own work has no ticket to ask on: its questions wait on the floor, where they are answered.
      if (question && !queued.has(issue.identifier)) {
        const asked = await askOnTicket({
          trackerImpl: config.project.tracker, issueKey: issue.identifier, question, repoRoot: opts.repoRoot,
          ...(config.floor.public_url ? { floorUrl: `${config.floor.public_url.replace(/\/+$/, "")}/units/${encodeURIComponent(issue.identifier)}` } : {}),
          ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
        });
        // The comment as posted: a reply after it, by anyone but the factory, is the answer.
        if (asked.kind === "posted") d.registry.recordRunEvent("intake.asked", asked.comment, INTAKE_WRITER);
        else ctx.writebackErrors.push({ identifier: issue.identifier, message: asked.why });
      }
      // The people this outcome concerns, each by their own channel; a failure is recorded and never stops the pass.
      for (const notice of personalNotices(d.result, issue, config, question)) {
        for (const r of await notifyPeople(opts.repoRoot, notice, { ...(opts.env !== undefined ? { env: opts.env } : {}), ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}) })) {
          try {
            d.registry.recordUnitEvent(issue.identifier, r.ok ? "notify.sent" : "notify.failed", r.ok ? { notification: "person", adapter: "notify/person", subject: notice.subject, to: r.to } : { notification: "person", adapter: "notify/person", reason: r.reason ?? "adapter_error", to: r.to }, NOTIFY_WRITER);
          } catch (err) {
            notifyFailures.push({ identifier: issue.identifier, reason: redactText(errorMessage(err)) });
          }
          if (!r.ok) notifyFailures.push({ identifier: issue.identifier, reason: `${r.to}: ${r.reason ?? "adapter_error"}` });
        }
      }
      if (d.result.kind === "halted") {
        try {
          const sent = await sendNotification({
            repoRoot: opts.repoRoot,
            impl: config.project.notify,
            notification: { kind: "halt", runId: d.result.runId, traceId: d.traceId, unitId: d.result.identifier, failureMode: d.result.reason, detail: d.result.detail },
            registry: d.registry,
            ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
            ...(opts.env !== undefined ? { env: opts.env } : {}),
          });
          if (sent.kind === "failed") notifyFailures.push({ identifier: d.result.identifier, reason: sent.reason });
        } catch (err) {
          // A halt nobody could be told about is still a halt: it is on the floor and in the halt log.
          notifyFailures.push({ identifier: d.result.identifier, reason: redactText(errorMessage(err)) });
        }
      }
    }
    return d.result;
  };
  // At most factory.max_concurrent units of the whole line at once, each started as a slot frees, in the order taken.
  const dispatched = await Promise.all(taken.map((issue) => admission.run(config.factory.max_concurrent, () => work(issue)).finally(() => admission.release(issue.identifier))));
  // What this pass learned goes to the records branch beside the certificates: never the default branch, never a pull request (ADR-082).
  if (dispatched.some((d) => d.kind !== "skipped") || outside.length > 0) {
    try {
      await oneAtATime(lessonTurns, opts.repoRoot, () => publishLessons(opts.repoRoot, { recordsBranch: config.factory.records_branch, gitHost: config.project.git_host, ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), env: opts.env ?? process.env }));
    } catch (err) {
      ctx.writebackErrors.push({ identifier: "lessons", message: `the lessons in AGENTS.memory.md were not published: ${redactText(errorMessage(err))}` });
    }
  }
  return { dispatched, waiting, writebackErrors: ctx.writebackErrors, learnFailures, notifyFailures, outside };
}

/** The required CI gates whose workflow the unit's change does not start: its files against the default branch, in the repository's own workflows. */
function notApplicableForChange(consumerRoot: string, workspace: string, base: string, required: readonly string[]): readonly string[] {
  const diff = spawnSync("git", ["diff", "--name-only", `origin/${base}...HEAD`], { cwd: workspace, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  const changed = diff.status === 0 && !diff.error ? diff.stdout.split("\n").filter(Boolean) : undefined;
  return notTriggered(consumerRoot, required, changed, base);
}
