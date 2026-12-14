// "Run until merged" (W3-RUNNER-007, FR-LOOP-03, design.md §3.2 steps
// 4–8). Composes the harness client, publish.ts and the CI-checks poll
// into one unit's full attempt loop: run → publish → watch checks →
// (feedback + retry) up to `max_attempts`, or merge on green. The agent
// never pushes, opens a PR, or merges (CONTRACT.md rule 5) — this is the
// one place that does, and only through `tera_git_*`.

import { failureSignature, sameObservation } from "./failure-signature.ts";
import type { FailedRun } from "../evidence/ci-ingest.ts";
import { webUrl } from "../runtime/web-url.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { AttemptStoppedError, type HarnessClient } from "../harness/harness-client.ts";
import { publishAttempt } from "./publish.ts";
import { startPhase } from "./phase-timing.ts";
import { agentAuthor, commitAttempt, foldAttempts } from "./attempt-commit.ts";
import { signinDetail } from "../harness/agent-failure.ts";
import { CANNOT_BUILD_FILE, readStop } from "./cannot-build.ts";
import { QUESTION_CATEGORIES } from "./question-category.ts";
import type { Question } from "../types/generated/events/unit-halted.ts";
import { LESSON_FILE, takeLesson } from "../memory/builder-lesson.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE } from "./proof-methods.ts";
import type { Objection, ReviewOutcome } from "./inspection.ts";
import { REMOVED_TESTS_FILE, takeRemovals } from "./test-removals.ts";
import { readUnitPlan, UNIT_PLAN_FILE, validateUnitPlan } from "./decompose.ts";
import { PLAN_TRIAGE_FILE, readTriage, type TriageRead } from "./plan-triage.ts";
import { terafactoryRoot as defaultTerafactoryRoot } from "../adapters/loader.ts";
import type { UnitPlan } from "../types/generated/unit-plan.ts";
import { scanBranchForSecrets } from "./secret-scan.ts";
import { callAdapter } from "../adapters/loader.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";
import { redactText } from "../harness/redaction.ts";
import { decisiveChecks, namesGate, summarizeChecks, formatFailingChecksFeedback, type PrCheck } from "./checks.ts";
import { mergeBlockedDetail, mergeRefusal } from "./merge-refusal.ts";
import { CHECK_RUN_NAME } from "../certify/publish.ts";
import { writeProvenanceRecord, type ProvenanceInputs } from "../provenance/record.ts";
import { pricedResult, type RateCard } from "../routing/rate-card.ts";
import type { HarnessClientResult } from "../types/generated/harness-result.ts";
import { attemptDiff, PREVIOUS_ATTEMPT_DIFF, type FeedbackFiles } from "./feedback-files.ts";
import type { AgentId } from "../types/generated/vocabulary.ts";
import type { PayloadAttemptFeedback } from "../types/generated/events/attempt-feedback.ts";
import type { WithAgentOutput } from "../harness/agent-output.ts";

export interface RunUntilMergedOptions {
  readonly unitId: string;
  readonly worktree: string;
  /** The initial, already-assembled prompt (ticket + spec + AGENTS.md + WORKFLOW.md + lessons, per design.md §3.2 step 3) — this module owns only appending CI/review feedback for retries, not the initial assembly. */
  readonly promptPath: string;
  readonly branch: string;
  readonly base: string;
  readonly prTitle: string;
  /**
   * Files the factory derives from the agent's work, written into the checkout before each attempt is committed
   *: a specification and features rendered from recovered rules. Deterministic; it never writes
   * what the agent wrote.
   */
  readonly derive?: (worktree: string) => readonly string[];
  /** The pull request's description when it is opened; a function is read then, so it carries what the attempt's gates found. */
  readonly prBody: string | (() => string);
  readonly harness: HarnessClient;
  /** The agent the harness client runs (`factory.harness`); attempts are recorded as its work, so the floor can say which agent made them. */
  readonly agent?: string;
  /** `factory.commit_author`: credit `agent` as the attempt commit's author (default), or keep the repository identity. */
  readonly commitAuthor?: "agent" | "repository";
  /**
   * Called when the builder's account hits a usage limit: the next
   * ready agent to hand the ticket to, or null to halt agent_limit. The
   * attempt the limit cut short is not counted against the ticket.
   */
  readonly onAgentLimit?: (agent: string | undefined, message: string) => Promise<{ readonly harness: HarnessClient; readonly agent: AgentId } | null>;
  /** Where the builder's `removed-tests.yaml` is kept, out of the worktree, so it is never committed. */
  readonly removalsPath?: string;
  /** Where the builder's `lesson.md` is kept, out of the worktree, so it is never committed. */
  readonly lessonPath?: string;
  /** Puts what is wrong with the inspector's proofs to the inspector: revised, kept as they were, or not held (ADR-097). */
  readonly disputeInspection?: (objection: Objection) => Promise<ReviewOutcome>;
  /** The hidden proofs of these criteria, as the builder is shown them on a deadlock the inspector kept (ADR-097). */
  readonly revealProofs?: (acIds: readonly string[]) => Promise<{ readonly text: string; readonly revealed: readonly string[] }>;
  /**
   * What the platform can read that the builder's sandbox cannot, named in a refusal: the prompt section
   * to give the next attempt, or null when there is nothing new to give.
   */
  readonly gatherEvidence?: (declined: string) => Promise<string | null>;
  readonly policyDigest: string;
  /** `factory.rate_card`: prices an attempt whose agent reports tokens and no dollars. */
  readonly rateCard?: RateCard;
  readonly gitImpl: string;
  readonly repoRoot: string;
  readonly consumerRoot: string;
  readonly maxAttempts: number;
  /** The same failure on this many attempts in a row halts the unit no_progress; 0 or absent: never (ACQA-12). */
  readonly repeatFailureLimit?: number;
  /** Attempts that must have tried to build the ticket before its unit plan is honoured; 0 or absent: the agent's choice (ADR-095). */
  readonly splitAfterAttempts?: number;
  /** A product's planning unit (ADR-109): its agent reads the description first, in plan-triage.yaml, unless the person confirmed the words. */
  readonly planning?: { readonly confirmed: boolean };
  readonly autoMerge: boolean;
  readonly mergeStrategy?: "merge" | "squash" | "rebase";
  readonly registry: RunRegistry;
  readonly writer: Writer;
  /** Test seams — production defaults are 30s / 20 polls (10 minutes). */
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  /** How long CI that has started (every required check reported, one still running) is waited on before checks_unavailable; `factory.ci_wait_minutes` (ADR-095). */
  readonly ciWaitMs?: number;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** How often a running attempt looks for a stop from another process; STOP_POLL_MS unless a test shortens it. */
  readonly stopPollMs?: number;
  /** Called as each session ends, on every path, before the loop reads or commits what it wrote: the runner hands its files back to the loop's user. */
  readonly afterSession?: () => void;
  /** The policy's local gates on the attempt's commit, run before anything is pushed; absent when policy declares none. */
  readonly verify?: (attempt: number) => Promise<VerifyOutcome>;
  /** The checks the trusted policy requires from the PR's CI (certify.required_gates that are not command gates): waited for until each has reported. */
  readonly requiredChecks?: readonly string[];
  /** The required checks this change's files do not start, read once the PR exists: not waited for, not missing. */
  readonly notApplicable?: () => readonly string[];
  /** Which of the PR's failing checks fail on its base as well (ci-baseline.ts, ADR-066 D8); absent, every failure is the change's. */
  readonly failingOnBase?: (failing: readonly string[]) => Promise<readonly string[]>;
  /** What failed on the named checks, for the retry prompt: log tails and failing tests, read from the host. */
  readonly failureDetails?: (failing: readonly string[]) => Promise<readonly FailedRun[]>;
  /** Whether a person granted an exception, in force now, for every one of these checks the base fails too (ADR-069): then the unit goes on to wait for a person's merge. */
  readonly excepted?: (gates: readonly string[]) => boolean;
  /** The unit comes back to work (a recovery, or a worker restart after one): work it already committed is checked as it stands before the agent is asked for anything. */
  readonly recheckFirst?: boolean;
  /** Where the previous attempt's diff is written for the builder's next session; absent, a retry is not pointed at one. */
  readonly feedbackFiles?: FeedbackFiles;
  /** floor.public_url, for the Tera-Floor-Url trailer; absent when the floor has no public address. */
  readonly floorUrl?: string;
  /** Who sent the ticket, as the tracker names them; a Tera-Requested-By trailer on every commit. */
  readonly requestedBy?: string;
  /** The station whose attempts these are (ADR-065); the builder by default. */
  readonly station?: string;
  /** What each attempt's provenance record needs beyond the harness result (FR-PROV-01); absent: no record is written. */
  readonly provenance?: {
    /** The agent the policy ran; absent for `auto` until routing records its choice. */
    readonly agent?: NonNullable<HarnessClientResult["agent"]>;
    readonly workflowDigest?: string;
    /** The trusted policy's digest, the one the certificate names. */
    readonly policyDigest: string;
    /** The ticket's class at dispatch. */
    readonly ticketClass?: string;
    /** The permission tier the builder's session runs under. */
    readonly permissionTier?: "low" | "medium" | "high";
    /** The command allowlist and write scope the builder runs under. */
    readonly allowedCommands?: readonly string[];
    readonly writeScope?: readonly string[];
    /** The headings of the lessons the builder was given. */
    readonly lessons?: readonly string[];
    /** The context providers the session was given. */
    readonly contextProviders?: readonly string[];
    readonly runner: ProvenanceInputs["runner"];
  };
}

/**
 * `failed` carries the agent-fixable gate failures (FAIL outcomes) as feedback;
 * `environment` a check whose declared need is down, which halts the unit for
 * repair instead; anything else is left to the certifier.
 */
export type VerifyOutcome =
  | { readonly kind: "passed" }
  /** `inspectorFault`: failing proofs that call an interface nobody named, the inspector's to correct before the builder hears of them. */
  | { readonly kind: "failed"; readonly feedback: string; readonly gates: readonly string[]; readonly inspectorFault?: string; /** Proofs that error the same way before and after the change: the inspector's to revise. */ readonly testFault?: string; /** The criteria whose hidden proofs failed (ADR-097). */ readonly criteria?: readonly string[] }
  | { readonly kind: "environment"; readonly detail: string; readonly gates: readonly string[] }
  /** The inspection could not prove criteria the unit needs proven: no builder attempt changes that. */
  | { readonly kind: "unprovable"; readonly detail: string; readonly gates: readonly string[] }
  /** Every failure is one the base shows too (ADR-066 D8): nothing is the change's to fix. */
  | { readonly kind: "baseline"; readonly detail: string; readonly gates: readonly string[] }
  /** The inspector's agent refused its credential: the unit stops for a person to reconnect it, nothing set aside. */
  | { readonly kind: "agent_signin"; readonly detail: string };

export type RunUntilMergedOutcome =
  | { readonly kind: "merged"; readonly attempts: number; readonly prNumber?: number; readonly prUrl?: string }
  /** The agent judged the ticket too large and wrote a unit plan that validates; nothing was committed. */
  | { readonly kind: "decomposed"; readonly attempts: number; readonly plan: UnitPlan; /** A product plan's reading: how it serves what was asked. */ readonly reading?: string }
  /** A product plan found no software to build in its description (ADR-109); nothing was planned. */
  | { readonly kind: "triaged"; readonly attempts: number; readonly triage: TriageRead & { readonly kind: "triage" } }
  | { readonly kind: "halted"; readonly attempts: number; readonly reason: string; readonly detail: string };

const DEFAULT_POLL_INTERVAL_MS = 30_000;
// The event's cap on feedback text; the retry prompt keeps it whole.
const FEEDBACK_EVENT_MAX = 20_000;
// The agent.output event's cap per line; the attempt's agent-stderr file keeps it whole.
const AGENT_OUTPUT_LINE_MAX = 500;
// What the builder said of an attempt that changed nothing: enough for the inspector and a person to weigh it.
const BUILDER_ACCOUNT_MAX = 2_000;
const DEFAULT_MAX_POLLS = 20; // 10 minutes at the default interval
// An agent's own limit on one turn (ACP max_turn_requests, max_tokens): the work stopped, it did not go wrong.
const CUT_SHORT = /^max_[a-z_]+$/;
// A session that ended sooner than this with nothing written never tried to build the ticket, so it does not earn a split.
const SPLIT_TRY_MIN_MS = 5 * 60_000;
// Rounds a unit may be given back for tests the inspector corrected: past them the ticket, not the tests, is in question.
const MAX_FREE_ROUNDS = 3;

const isProof = (g: string): boolean => g === HOLDOUT_TEST_GATE || g === HOLDOUT_RULE_GATE;
/** Only the inspector's hidden proofs failed: nothing the project itself checks (ADR-097). */
const proofOnly = (gates: readonly string[]): boolean => gates.length > 0 && gates.every(isProof);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function adapterCallOpts(opts: RunUntilMergedOptions) {
  return {
    repoRoot: opts.repoRoot,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
  };
}

/**
 * Appends a feedback section to the original prompt for a retry and writes it
 * as `attempts/<unit>/<attemptNo>/prompt.md`, a sibling of the first attempt's
 * directory: the retry's transcript and provenance land next to it, never over
 * the earlier attempt's (design.md §7.5).
 */
/**
 * The next attempt's prompt: the ticket's whole prompt and the feedback for a
 * fresh session; only the feedback for one that continues the session that
 * already holds the ticket and its own earlier work.
 */
export function writeRetryPrompt(originalPromptPath: string, originalPrompt: string, feedback: string, attemptNo: number, continued = false): string {
  const dir = join(dirname(dirname(originalPromptPath)), String(attemptNo));
  mkdirSync(dir, { recursive: true });
  const retryPath = join(dir, "prompt.md");
  writeFileSync(retryPath, redactText(continued ? `${feedback}\n` : `${originalPrompt}\n\n---\n\n${feedback}\n`));
  return retryPath;
}

type ChecksOutcome = { readonly summary: "passed" | "failed" | "not_configured" | "timed_out" | "unreadable"; readonly checks: readonly PrCheck[]; readonly detail?: string };

// The git host failing to answer this many polls in a row (an outage, not a blip) stops the unit typed; fewer are polled through.
const UNREADABLE_POLLS_MAX = 5;

/** Polls the PR's checks until they settle; `head`, the commit pushed, keeps the previous head's checks from being read as its. */
async function waitForChecksToSettle(opts: RunUntilMergedOptions, prNumber: number, head: string | null): Promise<ChecksOutcome> {
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxPolls = opts.maxPolls ?? DEFAULT_MAX_POLLS;
  let lastChecks: readonly PrCheck[] = [];
  const required = (opts.requiredChecks ?? []).filter((n) => !(opts.notApplicable?.() ?? []).includes(n));

  // A check that never registers is given maxPolls; CI that has started is given its own, longer time to finish.
  const runningMaxPolls = Math.max(maxPolls, Math.ceil((opts.ciWaitMs ?? 0) / pollIntervalMs));
  let limit = maxPolls;
  let unreadable = 0;
  for (let poll = 0; poll < limit; poll++) {
    const result = await callAdapter({ category: "git", impl: opts.gitImpl, fn: "tera_git_pr_checks", args: [String(prNumber), ...(head ? [head] : [])], ...adapterCallOpts(opts) }).catch((err: unknown) => ({ parsed: undefined, exitCode: null, error: err instanceof Error ? err.message : String(err) }));
    const parsed = result.parsed as { ok: boolean; reason?: string; detail?: string; checks?: PrCheck[]; stale?: boolean } | undefined;
    if (parsed?.ok === false && parsed.reason === "not_configured") return { summary: "not_configured", checks: [] };
    if (parsed?.ok !== true) {
      // The host did not answer this poll (a 502, a rate limit, the network): the next poll asks again.
      unreadable++;
      const why = parsed ? `${parsed.reason ?? "unknown"}${parsed.detail ? `: ${parsed.detail}` : ""}` : "error" in result ? result.error : `no parseable answer (exit ${result.exitCode})`;
      if (unreadable >= UNREADABLE_POLLS_MAX) return { summary: "unreadable", checks: lastChecks, detail: redactText(why).slice(0, FEEDBACK_EVENT_MAX) };
      if (poll < limit - 1) await sleep(pollIntervalMs);
      continue;
    }
    unreadable = 0;

    // Right after a push the PR can still show the previous head's checks: they say nothing of this commit (ACQA-124).
    if (parsed.stale === true) {
      if (poll < limit - 1) await sleep(pollIntervalMs);
      continue;
    }
    // The factory's own verdict is not CI: a builder cannot fix it, and an earlier attempt's stays on an unchanged commit (testbed AW-106).
    lastChecks = decisiveChecks((parsed.checks ?? []).filter((c) => c.name !== CHECK_RUN_NAME), required);
    const summary = summarizeChecks(lastChecks, required);
    if (summary !== "pending") return { summary, checks: lastChecks };
    const started = lastChecks.length > 0 && required.every((n) => lastChecks.some((c) => namesGate(c.name, n)));
    limit = started ? runningMaxPolls : maxPolls;
    if (poll < limit - 1) await sleep(pollIntervalMs);
  }
  return { summary: "timed_out", checks: lastChecks };
}

async function mergePr(opts: RunUntilMergedOptions, prNumber: number): Promise<void> {
  const strategy = opts.mergeStrategy ?? "squash";
  const result = await callAdapter({ category: "git", impl: opts.gitImpl, fn: "tera_git_pr_merge", args: [String(prNumber), strategy], ...adapterCallOpts(opts) });
  const parsed = result.parsed as { ok: boolean; reason?: string; detail?: string } | undefined;
  if (!parsed || parsed.ok !== true) {
    // The host's own words say which rule refused (a method not allowed, a required check, a review).
    const why = parsed?.detail ? `: ${redactText(parsed.detail).replace(/\s+/g, " ").slice(0, 300)}` : "";
    throw new Error(`tera_git_pr_merge failed: ${parsed?.reason ?? "unknown"} (exit ${result.exitCode})${why}`);
  }
}

function halt(opts: RunUntilMergedOptions, attempts: number, reason: string, detail: string, gate?: string, question?: Question): RunUntilMergedOutcome {
  writeHaltLogEntry(opts.consumerRoot, {
    failureMode: reason,
    traceId: newTraceId(),
    context: { unit_id: opts.unitId, attempts: String(attempts), detail },
  });
  // A typed HALT: the andon lane shows its code and the recovery the guardrails name for it.
  opts.registry.recordHalt(opts.unitId, { code: reason, loopCount: attempts, ...(gate ? { gate } : {}), ...(question ? { question } : {}) }, opts.writer);
  return { kind: "halted", attempts, reason, detail };
}

/**
 * The trailers every loop commit carries: the unit and run, who
 * sent the ticket, and the unit's floor page when floor.public_url
 * is set. No co-author trailer: the agent is credited as the commit's author
 *, nothing else.
 */
export function sessionTrailers(unitId: string, runId: string, floorUrl?: string, requestedBy?: string): string {
  const lines = [`Tera-Unit: ${unitId}`, `Tera-Run: ${runId}`];
  // One line: a tracker name never breaks the trailer block.
  if (requestedBy) lines.push(`Tera-Requested-By: ${requestedBy.replace(/[\r\n]+/g, " ").trim()}`);
  if (floorUrl) lines.push(`Tera-Floor-Url: ${floorUrl.replace(/\/+$/, "")}/units/${encodeURIComponent(unitId)}`);
  return lines.join("\n");
}

/** How often a running attempt checks whether a person stopped its unit; the agent ends within about this long. */
export const STOP_POLL_MS = 1000;

/** Whether someone (the floor, `terafactory stop`) halted the unit since this loop last looked. */
function stoppedElsewhere(opts: RunUntilMergedOptions): boolean {
  opts.registry.refresh();
  return opts.registry.unit(opts.unitId)?.state === "halted";
}

// A local rev-list or diff-tree; 30s covers a cold, large repository.
const REV_LIST_TIMEOUT_MS = 30_000;

/** The paths a commit changed; the runner's own account of what an attempt wrote. */
function filesInCommit(worktree: string, sha: string): readonly string[] | undefined {
  const run = spawnSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha], { cwd: worktree, encoding: "utf8", timeout: REV_LIST_TIMEOUT_MS });
  return run.status === 0 && !run.error ? run.stdout.split("\n").filter(Boolean) : undefined;
}

/** Commits on the unit's branch that its base does not have. */
function commitsAhead(worktree: string, base: string): { readonly kind: "ok"; readonly count: number } | { readonly kind: "failed"; readonly detail: string } {
  const run = spawnSync("git", ["rev-list", "--count", `${base}..HEAD`], { cwd: worktree, encoding: "utf8", timeout: REV_LIST_TIMEOUT_MS });
  if (run.status !== 0 || run.error) return { kind: "failed", detail: `git rev-list failed: ${(run.stderr || run.error?.message || String(run.status)).trim()}` };
  return { kind: "ok", count: Number.parseInt(run.stdout.trim(), 10) };
}

/** Whether the worktree holds changes not yet committed: work an attempt left. */
function worktreeDirty(worktree: string): boolean {
  const run = spawnSync("git", ["status", "--porcelain"], { cwd: worktree, encoding: "utf8", timeout: REV_LIST_TIMEOUT_MS });
  return run.status === 0 && run.stdout.trim() !== "";
}

/** The worktree's HEAD, or null when git cannot say. */
function headOf(worktree: string): string | null {
  const run = spawnSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8", timeout: REV_LIST_TIMEOUT_MS });
  return run.status === 0 && !run.error ? run.stdout.trim() : null;
}

/** The commits the agent made itself since `before`, oldest first: its own work, left as it made them (ADR-062). */
function agentCommits(worktree: string, before: string | null): { sha: string; message: string }[] {
  if (before === null) return [];
  const run = spawnSync("git", ["log", "--reverse", "--format=%H%x00%B%x1e", `${before}..HEAD`], { cwd: worktree, encoding: "utf8", timeout: REV_LIST_TIMEOUT_MS });
  if (run.status !== 0 || run.error) return [];
  return run.stdout.split("\x1e").map((e) => e.trim()).filter(Boolean).map((e) => ({ sha: e.slice(0, e.indexOf("\0")), message: e.slice(e.indexOf("\0") + 1).trim() }));
}

function stoppedOutcome(attempts: number): RunUntilMergedOutcome {
  return { kind: "halted", attempts, reason: "operator_stop", detail: "a person stopped the unit" };
}

/**
 * Runs one unit through building → verifying: harness attempts, publish
 * (push + PR), and watching checks, feeding failures back into the next
 * attempt in the same worktree/branch/session (FR-LOOP-03), up to
 * `max_attempts`. A publish failure or an unreadable/timed-out check
 * status is a typed HALT immediately (retrying the agent cannot fix a
 * broken adapter call or host outage) — only a failing *check result* is
 * fed back as agent feedback for the next attempt.
 */
export async function runUnitUntilMerged(opts: RunUntilMergedOptions): Promise<RunUntilMergedOutcome> {
  const { registry, writer, unitId } = opts;
  // Enter from the unit's current state along §7.3's frozen machine
  // (queued -> planned -> building): a caller that already planned the
  // unit, or a dispatcher that already admitted it to building, owns
  // those earlier edges.
  const entryState = registry.unit(unitId)?.state ?? "queued";
  if (entryState === "queued") registry.transitionUnit(unitId, "planned", writer);
  if (entryState !== "building") registry.transitionUnit(unitId, "building", writer);

  // The attempt is the agent's work; state changes stay the scheduler's (design.md §8.3 actor kinds).
  // The builder can change mid-unit when its account hits a usage limit and another agent takes over.
  let harness = opts.harness;
  let agent = opts.agent;
  let provenanceAgent = opts.provenance?.agent;
  let attemptWriter: Writer = agent ? { kind: "harness", component: agent } : writer;
  const originalPrompt = readFileSync(opts.promptPath, "utf8");
  let sessionId: string | undefined;
  let feedback: string | undefined;
  // The last attempt failed the inspector's proofs: a refusal now objects to them.
  let failedInspection = false;
  // The platform adds what a declined ticket lacked at most once: another round of the same refusal is a person's to answer.
  let evidenceTried = false;
  // Attempts that went on to build, or ran and did not complete: a split is the answer to a ticket that did not fit, never a first move (ADR-095).
  let triedBuilds = 0;
  // A stop that does not validate goes back to the agent once with why; a second is kept as written.
  let stopSentBack = false;
  // The checks the last attempt failed and what it was told: an attempt that changes nothing meets them again.
  let lastFailed: { readonly gates: readonly string[]; readonly feedback: string } | null = null;
  // Rounds given back to the builder because the inspector corrected the tests it was failing (ADR-097).
  let freeRounds = 0;
  // The same failure on consecutive attempts: the change did not move it, and another attempt is unlikely to (ACQA-12).
  let lastSignature: string | null = null;
  let repeats = 0;
  const repeatedFailure = (gates: readonly string[], text: string): number => {
    const signature = failureSignature(gates, text);
    repeats = signature === lastSignature ? repeats + 1 : 1;
    lastSignature = signature;
    return repeats;
  };
  // On record as well as in the retry prompt, so the floor can show what each retry was told (D3).
  const giveFeedback = (attemptNo: number, reason: PayloadAttemptFeedback["reason"], told: string, failed?: readonly string[], cause?: NonNullable<PayloadAttemptFeedback["cause"]>, revealed?: readonly string[]): string => {
    // A change that failed its checks is given back whole, beside what the checks said of it.
    const diff = opts.feedbackFiles && (reason === "gates_failed" || reason === "checks_failed") ? attemptDiff(opts.worktree, opts.base) : undefined;
    const text = diff ? `${told}\n\nYour previous attempt's change: ${opts.feedbackFiles!.write(attemptNo + 1, PREVIOUS_ATTEMPT_DIFF, diff)}` : told;
    const whose = cause ?? (reason === "proofs_revised" ? "inspector" : reason === "checks_failed" ? "pr_checks" : reason === "gates_failed" ? "change" : "agent");
    registry.recordUnitEvent(unitId, "attempt.feedback", { reason, next_attempt_no: attemptNo + 1, cause: whose, text: redactText(text).slice(0, FEEDBACK_EVENT_MAX), ...(failed && failed.length > 0 ? { failed: [...failed] } : {}), ...(revealed && revealed.length > 0 ? { revealed: [...revealed] } : {}) }, writer, attemptNo);
    return text;
  };

  /**
   * Publishes the attempt's commit and watches its checks: the unit's outcome,
   * or the feedback for the next attempt when its checks failed.
   */
  const publishAndWatch = async (attempt: number, attemptNo: number): Promise<RunUntilMergedOutcome | { readonly kind: "retry"; readonly feedback: string }> => {
    let published;
    // Pushing and opening the pull request is timed whether it succeeds or halts, and before any halt is recorded.
    const publishTimed = startPhase(registry, unitId, "publish", writer);
    try {
      published = await publishAttempt({
        repoRoot: opts.repoRoot,
        gitImpl: opts.gitImpl,
        branch: opts.branch,
        base: opts.base,
        title: opts.prTitle,
        body: typeof opts.prBody === "function" ? opts.prBody() : opts.prBody,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
      });
    } catch (err) {
      // guardrails.md's `git_error` ("git-host adapter returned a typed
      // failure") is the HALT code regardless of which adapter operation
      // failed; the specific operation/reason (GitPublishError.reason)
      // is preserved in `detail` for diagnosis, not as the code itself.
      const detail = err instanceof Error ? err.message : String(err);
      publishTimed();
      return halt(opts, attempt, "git_error", detail);
    }
    publishTimed();

    if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
    if (published.skipped) {
      // No PR system to watch (git=none) — pushing the branch was this host's whole publish step.
      registry.transitionUnit(unitId, "verifying", writer);
      return { kind: "merged", attempts: attempt };
    }

    // The floor links the PR from the moment it exists, not only once merged.
    // The adapter's URL is untrusted: anything but http(s) is dropped here and logged, so no event or write-back carries it.
    const prUrl = webUrl(published.prUrl);
    if (published.prUrl !== undefined && prUrl === null) {
      process.stderr.write(`${JSON.stringify({ event: "git.pr_url_refused", unit_id: unitId, pr_number: published.prNumber, detail: "not an http(s) URL", trace_id: registry.runTraceId })}\n`);
    }
    published = { ...published, ...(prUrl ? { prUrl } : { prUrl: undefined }) };
    registry.recordUnitEvent(unitId, "unit.pr_opened", { pr_number: published.prNumber!, ...(prUrl ? { pr_url: prUrl } : {}) }, writer);
    let settled = await waitForChecksToSettle(opts, published.prNumber!, headOf(opts.worktree));
    if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
    // With no check required, CI decides only what the change broke: one still running at the poll budget, or failing on the base as well, is reported and not waited on (ADR-095).
    const noneRequired = (opts.requiredChecks ?? []).filter((n) => !(opts.notApplicable?.() ?? []).includes(n)).length === 0;
    const failing = settled.checks.filter((c) => c.state === "fail").map((c) => c.name);
    const onBase = settled.summary === "failed" && opts.failingOnBase ? await opts.failingOnBase(failing) : [];
    if (noneRequired && (settled.summary === "timed_out" || (settled.summary === "failed" && onBase.length === failing.length))) {
      process.stderr.write(`${JSON.stringify({ event: "checks.not_required", unit_id: unitId, pr_number: published.prNumber, pending: settled.checks.filter((c) => c.state === "pending").map((c) => c.name), failing_on_base: onBase, trace_id: registry.runTraceId })}\n`);
      settled = { summary: "passed", checks: settled.checks };
    }
    if (settled.summary === "passed") {
      if (opts.autoMerge) {
        try {
          await mergePr(opts, published.prNumber!);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          // A review or branch rule the host holds the merge on is a person's to give, not a git error (ADR-097).
          const waitsFor = mergeRefusal(detail);
          return waitsFor !== null ? halt(opts, attempt, "merge_blocked", mergeBlockedDetail(published.prNumber, waitsFor, detail)) : halt(opts, attempt, "git_error", detail);
        }
      }
      registry.transitionUnit(unitId, "verifying", writer);
      return {
        kind: "merged",
        attempts: attempt,
        ...(published.prNumber !== undefined ? { prNumber: published.prNumber } : {}),
        ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}),
      };
    }
    if (settled.summary === "unreadable") {
      return halt(opts, attempt, "checks_unavailable", `the git host did not answer for PR #${published.prNumber}'s checks ${UNREADABLE_POLLS_MAX} times in a row: ${settled.detail ?? "no answer"}; repair the environment once the host answers again`);
    }
    if (settled.summary === "not_configured") {
      return halt(opts, attempt, "checks_unavailable", `tera_git_pr_checks reported not_configured for PR #${published.prNumber}`);
    }
    if (settled.summary === "timed_out") {
      const na = opts.notApplicable?.() ?? [];
      const absent = (opts.requiredChecks ?? []).filter((n) => !settled.checks.some((c) => namesGate(c.name, n)) && !na.includes(n));
      // Cancelled and never run again: the host's to re-run, not the change's to fix (ADR-097).
      const cancelled = settled.checks.filter((c) => c.state === "cancelled").map((c) => c.name);
      if (absent.length === 0 && cancelled.length > 0) return halt(opts, attempt, "checks_unavailable", `PR #${published.prNumber}'s required check${cancelled.length === 1 ? "" : "s"} ${cancelled.join(", ")} ${cancelled.length === 1 ? "was" : "were"} cancelled and never ran again: re-run ${cancelled.length === 1 ? "it" : "them"} on the git host, then press Repair environment`);
      return halt(opts, attempt, "checks_unavailable", absent.length > 0
        ? `PR #${published.prNumber} never reported the required check${absent.length === 1 ? "" : "s"} ${absent.join(", ")}: check that the CI runs on pull requests into the default branch, or stop requiring ${absent.length === 1 ? "it" : "them"} in Settings`
        : `checks for PR #${published.prNumber} were still running after ${Math.round(Math.max((opts.maxPolls ?? DEFAULT_MAX_POLLS) * (opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS), opts.ciWaitMs ?? 0) / 60_000)} minutes: raise factory.ci_wait_minutes in Settings if the CI takes longer`);
    }
    // failed: what the base fails as well is not the change's to fix (ADR-066 D8).
    if (onBase.length > 0 && onBase.length === failing.length) {
      // Excepted: never merged here; a person merges it past the check (ADR-069 D3, D6).
      if (opts.excepted?.(onBase)) {
        registry.transitionUnit(unitId, "verifying", writer);
        return { kind: "merged", attempts: attempt, prNumber: published.prNumber!, ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}) };
      }
      return halt(opts, attempt, "baseline_failing", `${onBase.join(", ")} ${onBase.length === 1 ? "fails" : "fail"} the same way on the base branch's own CI run, before this change: fix ${onBase.length === 1 ? "it" : "them"} on the default branch as a ticket of ${onBase.length === 1 ? "its" : "their"} own, or stop requiring ${onBase.length === 1 ? "it" : "them"} in Settings`, onBase[0]);
    }
    // Only the checks the change broke are the agent's; the ones the base fails too are said, so they are not chased.
    const own = settled.checks.filter((c) => !onBase.includes(c.name));
    const ownFailing = own.filter((c) => c.state === "fail").map((c) => c.name);
    // The failure itself, not only the check's name: the end of each log and the tests the report names.
    const details = opts.failureDetails && ownFailing.length > 0 ? await opts.failureDetails(ownFailing) : [];
    // A job the host never started ran nothing of the change: the account's to fix, never an attempt of the builder's (ADR-097).
    const unstarted = details.filter((d) => d.not_started !== undefined);
    if (unstarted.length > 0 && unstarted.length === ownFailing.length) {
      return halt(opts, attempt, "checks_unavailable", `the git host did not start or did not finish running ${unstarted.map((d) => d.name).join(", ")} for PR #${published.prNumber}: "${unstarted[0]!.not_started}". Fix it on the host's account or re-run the job there, then Repair environment; nothing in the change was run`, unstarted[0]!.name);
    }
    if (attempt >= opts.maxAttempts) {
      return halt(opts, attempt, "attempts_exhausted", `checks failed on attempt ${attempt}/${opts.maxAttempts} for PR #${published.prNumber}`);
    }
    const note = onBase.length > 0 ? `\n\nThese fail on the base branch too and are not yours to fix: ${onBase.join(", ")}.` : "";
    return { kind: "retry", feedback: giveFeedback(attemptNo, "checks_failed", `${formatFailingChecksFeedback(own, details)}${note}`, ownFailing) };
  };

  // Nothing the agent wrote leaves the machine with a secret in it (guardrails.md §5).
  const secretHalt = (attempt: number): RunUntilMergedOutcome | undefined => {
    const scan = scanBranchForSecrets(opts.repoRoot, opts.base);
    if (scan.kind === "unscannable") return halt(opts, attempt, "git_error", scan.detail);
    if (scan.kind === "found") return halt(opts, attempt, "secret_detected", `the attempt's changes add secrets: ${scan.findings.map((f) => `${f.file} (${f.kinds.join(", ")})`).join("; ")}`);
    return undefined;
  };

  // Back at work, what was already committed is checked first: its gates may pass now, and an attempt with nothing to do costs an attempt and a session.
  const built = opts.recheckFirst ? commitsAhead(opts.worktree, opts.base) : null;
  if (opts.recheckFirst && opts.verify && built?.kind === "ok" && built.count > 0) {
    const lastAttemptNo = registry.unit(unitId)?.attempts_count ?? 0;
    // Scanned again too: a repaired scanner decides afresh, and a commit it still finds a secret in never leaves (guardrails.md §5).
    const leak = secretHalt(0);
    if (leak) return leak;
    const verified = await opts.verify(0);
    if (stoppedElsewhere(opts)) return stoppedOutcome(0);
    if (verified.kind === "agent_signin") return halt(opts, 0, "agent_signin", verified.detail);
    if (verified.kind === "environment" && !proofOnly(verified.gates)) return halt(opts, 0, "environment_unavailable", verified.detail, verified.gates[0]);
    if (verified.kind === "baseline" && !opts.excepted?.(verified.gates)) return halt(opts, 0, "baseline_failing", verified.detail, verified.gates[0]);
    if (verified.kind === "failed") {
      feedback = giveFeedback(lastAttemptNo, "gates_failed", verified.feedback, verified.gates);
      failedInspection = verified.gates.some(isProof);
      lastFailed = { gates: verified.gates, feedback: verified.feedback };
    }
    else {
      const next = await publishAndWatch(0, lastAttemptNo);
      if (next.kind !== "retry") return next;
      feedback = next.feedback;
    }
  }

  // A retry continues the builder's session with the feedback alone; a session the agent can no longer load starts afresh with the whole prompt.
  const continueOrStart = async (session: string | undefined, promptPath: string, attemptNo: number, signal: AbortSignal, freshPrompt: (path: string) => void): Promise<HarnessClientResult> => {
    if (session === undefined) return harness.run(unitId, opts.worktree, promptPath, opts.policyDigest, signal);
    try {
      return await harness.resume(session, promptPath, signal);
    } catch (err) {
      if (err instanceof AttemptStoppedError || signal.aborted) throw err;
      process.stderr.write(`${JSON.stringify({ event: "harness.resume_failed", unit_id: unitId, session_id: session, trace_id: registry.runTraceId, detail: redactText(err instanceof Error ? err.message : String(err)) })}\n`);
      const fresh = feedback === undefined ? opts.promptPath : writeRetryPrompt(opts.promptPath, originalPrompt, feedback, attemptNo);
      freshPrompt(fresh);
      return harness.run(unitId, opts.worktree, fresh, opts.policyDigest, signal);
    }
  };

  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    if (stoppedElsewhere(opts)) return stoppedOutcome(attempt - 1);
    // The run-wide attempt number: a unit continued after a recovery keeps counting.
    const nextAttemptNo = (registry.unit(unitId)?.attempts_count ?? 0) + 1;
    let attemptPromptPath = feedback === undefined ? opts.promptPath : writeRetryPrompt(opts.promptPath, originalPrompt, feedback, nextAttemptNo, sessionId !== undefined);

    // A stop from another process is seen within STOP_POLL_MS and ends the agent's process group (FR-RUN-02).
    const stop = new AbortController();
    const watch = setInterval(() => {
      if (stoppedElsewhere(opts)) stop.abort();
    }, opts.stopPollMs ?? STOP_POLL_MS);
    // Who is working and on which attempt, visible on the floor while the attempt runs.
    registry.recordUnitEvent(unitId, "attempt.started", { attempt_no: nextAttemptNo, station: opts.station ?? "builder" }, attemptWriter);
    let result;
    // The HEAD the attempt started from: a commit the agent makes itself is folded into the loop's own.
    const headBefore = headOf(opts.worktree);
    try {
      result = pricedResult(await continueOrStart(sessionId, attemptPromptPath, nextAttemptNo, stop.signal, (fresh) => { attemptPromptPath = fresh; }), opts.rateCard ?? [], provenanceAgent ?? agent);
    } catch (err) {
      if (err instanceof AttemptStoppedError) {
        registry.recordAttempt(unitId, { exitCode: null, terminalState: "stopped" }, attemptWriter);
        return stoppedOutcome(attempt);
      }
      // The agent's own last words go on record before its failure halts the unit.
      const output = (err as WithAgentOutput).agentOutput;
      if (output && output.length > 0) registry.recordUnitEvent(unitId, "agent.output", { lines: [output[0]!, ...output.slice(1)].map((l) => l.slice(0, AGENT_OUTPUT_LINE_MAX)) as [string, ...string[]] }, attemptWriter, nextAttemptNo);
      throw err;
    } finally {
      clearInterval(watch);
      opts.afterSession?.();
    }

    // A turn a person's stop ended can come back as failed (Codex reports the killed turn so): it was stopped, not the agent's failure (rehearsal 4).
    const stoppedDuring = stop.signal.aborted || stoppedElsewhere(opts);
    registry.recordAttempt(
      unitId,
      {
        exitCode: result.exit_code,
        terminalState: stoppedDuring ? "stopped" : result.terminal_state,
        cost: { tokensIn: result.cost.tokens_in, tokensOut: result.cost.tokens_out, usd: result.cost.usd, ...(result.cost.usd_reported !== undefined ? { usdReported: result.cost.usd_reported } : {}), ...(result.cost.usd_source ? { usdSource: result.cost.usd_source } : {}) },
        filesWritten: result.files_written,
        durationMs: result.duration_ms,
      },
      attemptWriter,
    );
    sessionId = result.session_id;
    const attemptResult = result;
    const attemptNo = registry.unit(unitId)?.attempts_count ?? attempt;
    // Written when the attempt ends, and again with its commit once the loop makes one.
    const recordProvenance = (commits: { sha: string; message: string }[], filesWritten?: readonly string[]): void => {
      if (!opts.provenance) return;
      writeProvenanceRecord({
        unitId, attemptNo, runId: registry.run.run_id, traceId: registry.runTraceId, station: opts.station ?? "builder",
        ...(provenanceAgent ? { agent: provenanceAgent } : {}),
        result: attemptResult, promptPath: attemptPromptPath,
        ...(opts.provenance.workflowDigest ? { workflowDigest: opts.provenance.workflowDigest } : {}),
        policyDigest: opts.provenance.policyDigest, runner: opts.provenance.runner, commits,
        ...(opts.provenance.ticketClass ? { ticketClass: opts.provenance.ticketClass } : {}),
        ...(opts.provenance.permissionTier ? { permissionTier: opts.provenance.permissionTier } : {}),
        ...(opts.provenance.allowedCommands ? { allowedCommands: opts.provenance.allowedCommands } : {}),
        ...(opts.provenance.writeScope ? { writeScope: opts.provenance.writeScope } : {}),
        ...(opts.provenance.lessons ? { lessons: opts.provenance.lessons } : {}),
        ...(opts.provenance.contextProviders ? { contextProviders: opts.provenance.contextProviders } : {}),
        ...(filesWritten ? { filesWritten } : {}),
        interventions: registry.unitEvents(unitId).filter((e) => e.type === "operator_action").map((e) => ({ actor: { kind: e.actor.kind, id: e.actor.id }, action: String((e.payload as { action?: unknown }).action ?? "operator_action"), ts: e.ts })),
      });
    };
    recordProvenance([]);
    // A stop that lands as the attempt ends still wins: a stopped unit publishes nothing.
    if (stoppedDuring || stoppedElsewhere(opts)) return stoppedOutcome(attempt);

    if (result.exit_code !== 0) {
      // The agent's account refused to work (usage limit, not signed in): another attempt cannot succeed.
      // A credential the provider refused is a person's to reconnect, never a limit to wait out or hand on.
      if (result.failure_kind === "unauthorized") return halt(opts, attempt, "agent_signin", signinDetail(agent, result.final_message));
      if (result.failure_kind) {
        const why = "hit a usage or plan limit";
        // Another ready agent takes the ticket over on this attempt's budget.
        const next = await opts.onAgentLimit?.(agent, result.final_message ?? "");
        if (next) {
          harness = next.harness;
          agent = next.agent;
          provenanceAgent = next.agent;
          attemptWriter = { kind: "harness", component: next.agent };
          sessionId = undefined;
          attempt--;
          continue;
        }
        return halt(opts, attempt, "agent_limit", `the agent's account ${why}${result.final_message ? `: ${result.final_message}` : ""}`);
      }
      if (attempt >= opts.maxAttempts) {
        const reason = result.final_message ? `: ${result.final_message}` : "";
        return halt(opts, attempt, "attempts_exhausted", `harness attempt ${attempt}/${opts.maxAttempts} did not complete (terminal_state=${result.terminal_state})${reason}`);
      }
      // A session that died early (a CLI error, a crash) has not tried the ticket: only one that ran a while or left work counts towards a split (ADR-097).
      if ((result.duration_ms ?? 0) >= SPLIT_TRY_MIN_MS || headOf(opts.worktree) !== headBefore || worktreeDirty(opts.worktree)) triedBuilds++;
      feedback = result.terminal_state === "timed_out"
        ? giveFeedback(attemptNo, "did_not_complete", "The previous attempt ran out of its session's time before it finished. Its changes are still in the workspace: carry on from them, finish the ticket and leave the long runs (a whole test suite) to the factory's checks.")
        // A turn or token limit cut a session that was on its way (ADR-097): it carries on, never starts over.
        : CUT_SHORT.test(result.terminal_state)
          ? giveFeedback(attemptNo, "did_not_complete", `The previous attempt reached its ${result.terminal_state.replace(/^max_/, "").replace(/_/g, " ")} limit before it finished. Its changes are still in the workspace: carry on from where it stopped and finish the ticket.`)
          : giveFeedback(attemptNo, "did_not_complete", `The previous attempt did not complete successfully (terminal_state=${result.terminal_state}). Diagnose why and try a different approach.`);
      continue;
    }

    // The agent has no way to proceed without a person (ADR-072 D4, ADR-093): its questions stop the unit in Needs a person.
    const refusalPath = join(opts.worktree, CANNOT_BUILD_FILE);
    if (existsSync(refusalPath)) {
      const read = await readStop(refusalPath, opts.terafactoryRoot ?? defaultTerafactoryRoot());
      rmSync(refusalPath, { force: true });
      // A stop with no category from the vocabulary, no question or nothing looked at is the agent's to fix, once.
      if (read.kind === "invalid" && !stopSentBack && attempt < opts.maxAttempts) {
        stopSentBack = true;
        feedback = giveFeedback(attemptNo, "stop_invalid", `Your ${CANNOT_BUILD_FILE} was not accepted: ${read.why}.\n\nDecide whatever you can and state the assumption; stop only when no reasonable reading can be built and checked. If you still cannot proceed, write ${CANNOT_BUILD_FILE} again with schema_version: 2, a category (${QUESTION_CATEGORIES.join(", ")}), every question in questions, and what you looked at first in looked_at.`);
        continue;
      }
      const detail = read.detail;
      // Declined right after the inspector's proofs failed it: an objection to those proofs, put to the inspector once.
      if (failedInspection && opts.disputeInspection && attempt < opts.maxAttempts && (await opts.disputeInspection({ from: "builder", text: detail })) === "revised") {
        failedInspection = false;
        feedback = giveFeedback(attemptNo, "proofs_revised", `You declined to build to the inspector's proofs: ${detail}\n\nThe inspector has checked them against the ticket and the repository's own rules and revised them where you were right. Build the ticket now; if the proofs still contradict the repository, say so again in ${CANNOT_BUILD_FILE}.`);
        continue;
      }
      // Declined for want of what the platform can read and the sandbox cannot (a CI job's log): it is fetched and the attempt retried once.
      if (opts.gatherEvidence && !evidenceTried && attempt < opts.maxAttempts) {
        evidenceTried = true;
        const more = await opts.gatherEvidence(detail);
        if (more) {
          feedback = giveFeedback(attemptNo, "evidence_added", `You declined to build the ticket: ${detail}\n\n${more}\n\nterafactory fetched what you said was missing. Build the ticket with it; decline again only if it still cannot be built as written.`, undefined, "ticket");
          continue;
        }
      }
      return halt(opts, attempt, "ticket_not_buildable", detail, undefined, read.kind === "stop" ? read.question : undefined);
    }

    // A product's description is read before it is planned (ADR-109): as no product, recorded and nothing planned; as software, its reading goes with the plan.
    let reading: string | undefined;
    if (opts.planning && !opts.planning.confirmed) {
      const triagePath = join(opts.worktree, PLAN_TRIAGE_FILE);
      const planWritten = existsSync(join(opts.worktree, UNIT_PLAN_FILE));
      const read: TriageRead | null = existsSync(triagePath) ? await readTriage(triagePath, opts.terafactoryRoot ?? defaultTerafactoryRoot()) : null;
      rmSync(triagePath, { force: true });
      const refused = read === null
        ? (planWritten ? `you wrote ${UNIT_PLAN_FILE} without ${PLAN_TRIAGE_FILE}. Read the description first and write ${PLAN_TRIAGE_FILE} with its kind and reason, then the plan only if it reads as software` : null)
        : read.kind === "invalid" ? `your ${PLAN_TRIAGE_FILE} was rejected: ${read.why}. Write it again`
        : read.kind === "software" && !planWritten ? `you read the description as software but wrote no ${UNIT_PLAN_FILE}. Write the plan`
        : null;
      if (read?.kind === "triage") {
        // Read as no product: whatever plan came with it is never raised.
        rmSync(join(opts.worktree, UNIT_PLAN_FILE), { force: true });
        return { kind: "triaged", attempts: attempt, triage: read };
      }
      if (refused !== null) {
        rmSync(join(opts.worktree, UNIT_PLAN_FILE), { force: true });
        if (attempt >= opts.maxAttempts) return halt(opts, attempt, "unit_plan_invalid", `the product plan's reading is still missing or refused on attempt ${attempt}/${opts.maxAttempts}: ${refused}`);
        feedback = giveFeedback(attemptNo, "unit_plan_invalid", `The plan was not taken: ${refused}.`);
        continue;
      }
      if (read?.kind === "software") reading = read.reason;
    }

    // An oversized ticket: the agent wrote a unit plan instead of code (FR-PLAN-01).
    const planPath = join(opts.worktree, UNIT_PLAN_FILE);
    if (existsSync(planPath)) {
      let doc: unknown = null;
      let parseProblem: string | null = null;
      try {
        doc = readUnitPlan(planPath);
      } catch (err) {
        parseProblem = `not YAML: ${err instanceof Error ? err.message : String(err)}`;
      }
      rmSync(planPath, { force: true });
      const splitAfter = opts.splitAfterAttempts ?? 0;
      if (triedBuilds < splitAfter) {
        const why = `no attempt has tried to build ${unitId} yet, and a ticket is split only after one that did not fit`;
        if (attempt >= opts.maxAttempts) return halt(opts, attempt, "unit_plan_invalid", `${UNIT_PLAN_FILE} refused: ${why}`);
        feedback = giveFeedback(attemptNo, "unit_plan_invalid", `Your ${UNIT_PLAN_FILE} was refused: ${why}. Build the whole ticket as one change. If after building it truly cannot fit one reviewable change, write the plan then.`);
        continue;
      }
      const checked = parseProblem === null ? await validateUnitPlan(doc, unitId, opts.terafactoryRoot ?? defaultTerafactoryRoot()) : null;
      if (checked?.ok) return { kind: "decomposed", attempts: attempt, plan: checked.plan, ...(reading !== undefined ? { reading } : {}) };
      const problems = parseProblem ?? (checked && !checked.ok ? checked.problems.map((p) => `${p.path || "/"}: ${p.problem}`).join("; ") : "invalid");
      if (attempt >= opts.maxAttempts) return halt(opts, attempt, "unit_plan_invalid", `the unit plan still fails validation on attempt ${attempt}/${opts.maxAttempts}: ${problems}`);
      feedback = giveFeedback(attemptNo, "unit_plan_invalid", `Your ${UNIT_PLAN_FILE} was rejected: ${problems}. Fix the plan and write it again, or, if the ticket fits one change, implement it instead.`);
      continue;
    }

    triedBuilds++;

    // Tests the ticket asks to remove are explained, not committed: test.integrity reads the explanation from the run.
    if (opts.removalsPath) takeRemovals(join(opts.worktree, REMOVED_TESTS_FILE), opts.removalsPath);
    else rmSync(join(opts.worktree, REMOVED_TESTS_FILE), { force: true });
    // The builder's lesson is kept with the run for the learn step, never committed.
    if (opts.lessonPath) takeLesson(join(opts.worktree, LESSON_FILE), opts.lessonPath);
    else rmSync(join(opts.worktree, LESSON_FILE), { force: true });

    opts.derive?.(opts.worktree);
    // The loop owns the commit, so no prompt has to ask the agent for one (ADR-062); its trailers lead any commit back to its session.
    // Numbered as the run counts attempts, as its provenance and the floor do, not as this pass does.
    const commitMessage = `${opts.prTitle} (attempt ${attemptNo})\n\n${sessionTrailers(unitId, registry.run.run_id, opts.floorUrl, opts.requestedBy)}`;
    const committed = commitAttempt(opts.worktree, commitMessage, agent && opts.commitAuthor !== "repository" ? agentAuthor(agent) : undefined);
    if (committed.kind === "failed") return halt(opts, attempt, "git_error", committed.detail);
    // Work the agent committed itself is its attempt's work too: never taken for no change.
    const ownCommits = committed.kind === "clean" ? agentCommits(opts.worktree, headBefore) : [];
    if (committed.kind === "committed") recordProvenance([{ sha: committed.sha, message: commitMessage }], filesInCommit(opts.worktree, committed.sha));
    else if (ownCommits.length > 0) recordProvenance(ownCommits, ownCommits.flatMap((c) => filesInCommit(opts.worktree, c.sha) ?? []));
    const changed = committed.kind === "committed" || ownCommits.length > 0;
    // What is published is the tree verified, one commit on what was last published, never an earlier attempt's commit.
    if (changed) {
      const folded = foldAttempts(opts.worktree, unitId, opts.branch, opts.base);
      if (folded.kind === "failed") return halt(opts, attempt, "git_error", folded.detail);
    }

    // A round spent on proofs the inspector then corrected is not the builder's: it is given back, within MAX_FREE_ROUNDS (ADR-097).
    let refund = false;
    // Hidden proofs never stop a ticket before its pull request (ADR-097): what they leave unsettled goes on the certificate.
    let deliver: string | null = null;

    // An attempt that changed nothing would meet the failure it was told of again (ADR-042). When that failure was the
    // inspection's, the builder's account goes to the inspector to revise its proofs or keep them; a revision is checked
    // against the same commit. Proofs it keeps go on the certificate as they stand; any other failure stops the unit for a person.
    if (!changed && lastFailed && harness.doesNoWork !== true) {
      const account = redactText((result.final_message ?? "").trim()).slice(0, BUILDER_ACCOUNT_MAX);
      const review = failedInspection && opts.disputeInspection
        ? await opts.disputeInspection({ from: "stuck", text: `${account || "(the builder said nothing)"}\n\nThe failure it was shown:\n\n${lastFailed.feedback}` })
        : null;
      if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
      if (review === "revised") refund = true;
      else if (failedInspection && proofOnly(lastFailed.gates)) deliver = `the builder changed nothing after its hidden tests failed and says the change is right${review === "kept" ? "; the inspector kept its tests" : ""}${account ? `: ${account}` : ""}`;
      else {
        const reviewed = review === "kept" ? " The inspector reviewed its tests against the builder's account and kept them." : "";
        return halt(opts, attempt, "no_progress", `attempt ${attempt} changed nothing, so its failing checks (${lastFailed.gates.join(", ")}) would fail again.${reviewed}${account ? ` The builder said: ${account}` : ""}`, lastFailed.gates[0]);
      }
      failedInspection = false;
      lastFailed = null;
    }

    // A completed turn that changed nothing has not built the ticket; it never reaches verifying.
    if (harness.doesNoWork !== true && deliver === null) {
      const ahead = commitsAhead(opts.worktree, opts.base);
      if (ahead.kind === "failed") return halt(opts, attempt, "git_error", ahead.detail);
      if (ahead.count === 0) {
        if (attempt >= opts.maxAttempts) return halt(opts, attempt, "no_change", `attempt ${attempt}/${opts.maxAttempts} completed without changing any file on ${opts.branch}`);
        feedback = giveFeedback(attemptNo, "no_change", "The previous attempt ended without changing any file. The ticket is not done until its change is in this worktree: implement it now.");
        continue;
      }
    }

    const leak = secretHalt(attempt);
    if (leak) return leak;

    if (opts.verify && deliver === null) {
      let verified = await opts.verify(attempt);
      // What the inspector said of a proof that errored in its own code: kept, the failure is the change's to fix.
      let testReview: ReviewOutcome | null = null;
      if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
      // Proofs that call an interface nobody named are the inspector's to correct: revised, the same commit is verified again.
      if (verified.kind === "failed" && verified.inspectorFault && opts.disputeInspection && (await opts.disputeInspection({ from: "verification", text: verified.inspectorFault })) === "revised") {
        verified = await opts.verify(attempt);
        if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
      }
      // Proofs that error the same way before and after the change never reached their assertions: the inspector's to revise.
      else if (verified.kind === "failed" && verified.testFault && opts.disputeInspection) {
        testReview = await opts.disputeInspection({ from: "test_error", text: verified.testFault });
        if (testReview === "revised") {
          verified = await opts.verify(attempt);
          if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
        }
      }
      // Proofs that could not run in a fresh copy are the inspector's to make runnable, as an agent alone would (ADR-097).
      if (verified.kind === "environment" && proofOnly(verified.gates) && opts.disputeInspection && (await opts.disputeInspection({ from: "environment", text: verified.detail })) === "revised") {
        verified = await opts.verify(attempt);
        if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
      }
      // The run's last attempt changed nothing and its checks still fail (after a recovery the failure it answered was the run
      // before's): a dispute with the inspection's proofs goes to the inspector before the unit stops (ACQA-101).
      if (verified.kind === "failed" && attempt >= opts.maxAttempts && !changed && harness.doesNoWork !== true) {
        const account = redactText((result.final_message ?? "").trim()).slice(0, BUILDER_ACCOUNT_MAX);
        const review = proofOnly(verified.gates) && opts.disputeInspection
          ? await opts.disputeInspection({ from: "stuck", text: `${account || "(the builder said nothing)"}\n\nThe failure it was shown:\n\n${verified.feedback}` })
          : null;
        if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
        if (review === "revised") {
          verified = await opts.verify(attempt);
          if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
        } else if (!proofOnly(verified.gates)) {
          return halt(opts, attempt, "no_progress", `attempt ${attempt} changed nothing, so its failing checks (${verified.gates.join(", ")}) would fail again.${account ? ` The builder said: ${account}` : ""}`, verified.gates[0]);
        }
      }
      // A proof failing as it did last attempt, though the change moved in between, may be the proof's own fault: the
      // inspector works it through against the ticket before another builder attempt is spent on it (ACQA-124).
      // One it keeps is shown to the builder, as a developer sees a failing test (ADR-097).
      let reveal: { readonly text: string; readonly revealed: readonly string[] } | null = null;
      let rechecked: ReviewOutcome | null = null;
      if (verified.kind === "failed" && changed && opts.disputeInspection && proofOnly(verified.gates)
        // Word for word but for the run's own noise (timings, ids): a value that moved is the change moving it.
        && lastFailed !== null && sameObservation(lastFailed.feedback, verified.feedback)) {
        rechecked = await opts.disputeInspection({ from: "repeated", text: verified.feedback });
        if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
        // A corrected proof is run on the same commit, and the round the builder spent on it is given back.
        if (rechecked === "revised") {
          refund = true;
          verified = await opts.verify(attempt);
          if (stoppedElsewhere(opts)) return stoppedOutcome(attempt);
        } else if (opts.revealProofs && verified.kind === "failed" && (verified.criteria?.length ?? 0) > 0) {
          const shown = await opts.revealProofs(verified.criteria!);
          if (shown.revealed.length > 0) reveal = shown;
        }
      }
      if (verified.kind === "agent_signin") return halt(opts, attempt, "agent_signin", verified.detail);
      if (verified.kind === "environment" && !proofOnly(verified.gates)) return halt(opts, attempt, "environment_unavailable", verified.detail, verified.gates[0]);
      if (verified.kind === "environment") deliver = `the hidden tests could not run here: ${verified.detail}`;
      if (verified.kind === "unprovable") deliver = verified.detail;
      if (verified.kind === "baseline" && !opts.excepted?.(verified.gates)) return halt(opts, attempt, "baseline_failing", verified.detail, verified.gates[0]);
      if (verified.kind === "failed") {
        const same = repeatedFailure(verified.gates, verified.feedback);
        const repeatedOut = (opts.repeatFailureLimit ?? 0) > 0 && same >= opts.repeatFailureLimit! && attempt < opts.maxAttempts;
        // A round given back is not the last one, even at the attempt limit.
        const lastCharged = attempt >= opts.maxAttempts && !(refund && freeRounds < MAX_FREE_ROUNDS);
        if ((repeatedOut || lastCharged) && proofOnly(verified.gates)) {
          deliver = `its hidden tests still fail after ${attempt} attempt${attempt === 1 ? "" : "s"} (${(verified.criteria ?? verified.gates).join(", ")})`;
        } else {
          if (repeatedOut) return halt(opts, attempt, "no_progress", `the same failure on ${same} attempts in a row (${verified.gates.join(", ")}), so another attempt would meet it again: a person should look at what the checks ask for. It was: ${redactText(verified.feedback).slice(0, 600)}`, verified.gates[0]);
          if (lastCharged) return halt(opts, attempt, "attempts_exhausted", `gates failed on attempt ${attempt}/${opts.maxAttempts}: ${verified.gates.join(", ")}`);
          // A proof the inspector rechecked and kept is the criterion as written; shown when it can be (ADR-097).
          const kept = rechecked === "kept" ? "\n\nThe inspector worked this failing proof through against the ticket after it failed the same way twice, and kept it: the change does not yet meet the criterion as written." : "";
          const told = `${verified.feedback}${kept}${reveal ? `\n\n${reveal.text}` : ""}`;
          feedback = giveFeedback(attemptNo, "gates_failed", told, verified.gates, verified.inspectorFault || (verified.testFault && testReview !== "kept") ? "inspector" : "change", reveal?.revealed);
          failedInspection = verified.gates.some(isProof);
          lastFailed = { gates: verified.gates, feedback: verified.feedback };
          if (refund) {
            attempt--;
            freeRounds++;
            if (freeRounds > MAX_FREE_ROUNDS) return halt(opts, attempt, "no_progress", `the inspector corrected its tests ${freeRounds} times and the change still fails them: a person should look at what the ticket asks for`, verified.gates[0]);
          }
          continue;
        }
      }
    }

    if (deliver !== null) {
      // The pull request opens with the hidden tests' verdict as it stands; the certifier says what they left unproven (ADR-097).
      process.stderr.write(`${JSON.stringify({ event: "proofs.unsettled", unit_id: unitId, attempt_no: attemptNo, detail: redactText(deliver).slice(0, FEEDBACK_EVENT_MAX), trace_id: registry.runTraceId })}\n`);
    }

    const next = await publishAndWatch(attempt, attemptNo);
    if (next.kind !== "retry") return next;
    feedback = next.feedback;
    lastFailed = { gates: ["the pull request's checks"], feedback: next.feedback };
    failedInspection = false;
  }

  // Unreachable given the loop bound above, but keeps the function total.
  return halt(opts, opts.maxAttempts, "attempts_exhausted", "max attempts reached");
}
