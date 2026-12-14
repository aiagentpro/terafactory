// Merge queue (W3-RUNNER-009, FR-EXEC-05, design.md §11.5, PRD §7.2/§10.4).
// Two policy-selected modes (`factory.merge_queue`):
//  - local: one worker dequeues the lowest-rank gate-passed unit, pins the
//    base sha, rebases onto it through `tera_git_rebase`, invalidates and
//    reruns every evidence record not bound to the rebased subject, and
//    every narrow run in full,
//    certifies that subject, lease-pushes it and merges through
//    `tera_git_pr_merge --match-head-commit`, so the host merges exactly
//    the certified revision or nothing.
//  - host: enqueues the PR into the git host's merge queue, which rebuilds
//    the merge group and reruns required checks on it.
// The evidence store and certifier are W2 (Epic 3) modules, so they enter
// as ports over the frozen evidence-record / certificate-verdict contracts.

import { fastForwardBranch } from "../branching/fast-forward.ts";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";
import { isExpired } from "../evidence/binding.ts";
import { gitFailure } from "./rebase-continued.ts";
import { mergeBlockedDetail, mergeRefusal } from "./merge-refusal.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { CertificateVerdict } from "../types/generated/vocabulary.ts";

// Local `git rev-parse` / `rebase --abort` touch only the worktree; 30s covers a cold large repo.
const LOCAL_GIT_TIMEOUT_MS = 30_000;
// A rebase replays every unit commit locally; 2 minutes bounds a long branch without hanging the line.
const REBASE_ADAPTER_TIMEOUT_MS = 120_000;
// A push uploads the rebased unit branch; same bound as a rebase.
const PUSH_ADAPTER_TIMEOUT_MS = 120_000;
// A host merge or enqueue is one API call; 60s matches the loader's default adapter budget.
const MERGE_ADAPTER_TIMEOUT_MS = 60_000;
// The one conflict-resolution attempt is a harness attempt; bound it like one (factory.timeout_minutes default, design §3.3).
const DEFAULT_RESOLVE_CONFLICT_TIMEOUT_MS = 45 * 60_000;

export type EvidenceSubject = Required<Pick<EvidenceRecord["subject"], "commit" | "tree" | "base">>;

/** W2 evidence store, seen from the queue. `rerun` executes the record's gate against `subject` and returns the new record. */
export interface EvidencePort {
  listForUnit(unitId: string): Promise<readonly EvidenceRecord[]>;
  rerun(record: EvidenceRecord, subject: EvidenceSubject): Promise<EvidenceRecord>;
  /** The trusted policy's digest: a record made under another is stale like one made on another commit. */
  readonly policyDigest?: string;
  /** Whether a stale record is the certifier's to see again; one that is not (an optional check run on the host) is dropped, never rerun. */
  wanted?(record: EvidenceRecord): boolean;
}

/** W2 certifier. Owns the `verifying -> certified` edge; the queue never writes `certified`. */
export interface CertifierPort {
  certify(unitId: string, subject: EvidenceSubject, evidence: readonly EvidenceRecord[]): Promise<CertificateVerdict>;
}

/** Context for the one bounded conflict-resolution attempt (design §11.5 step 2); the worktree is no longer mid-rebase. */
export interface ConflictContext {
  readonly unitId: string;
  readonly worktree: string;
  readonly baseSha: string;
  readonly detail: string;
}

export interface MergeCandidate {
  readonly unitId: string;
  /** Topological rank from the scheduler's frontier (scheduler.ts FrontierEntry.rank). */
  readonly rank: number;
  readonly worktree: string;
  readonly branch: string;
  /** Absent when publish ran against a host with no PR system (publish.ts `skipped`) — nothing to push or merge. */
  readonly prNumber?: number;
}

export interface MergeQueueOptions {
  readonly candidates: readonly MergeCandidate[];
  /** factory.merge_queue. */
  readonly mode: "local" | "host";
  /** Base ref to rebase onto; the caller keeps it up to date (the queue never fetches). */
  readonly base: string;
  readonly gitImpl: string;
  readonly repoRoot: string;
  readonly consumerRoot: string;
  readonly registry: RunRegistry;
  readonly writer: Writer;
  readonly evidence: EvidencePort;
  readonly certifier: CertifierPort;
  readonly resolveConflict?: (ctx: ConflictContext) => Promise<void>;
  /**
   * No PR system (git_host none) and auto-merge on: land a CERTIFIED unit by
   * fast-forwarding `base` in `consumerRoot` to the certified commit.
   * Without it such a unit ends `certified_unmerged`.
   */
  readonly fastForwardBase?: boolean;
  readonly resolveConflictTimeoutMs?: number;
  readonly mergeStrategy?: "merge" | "squash" | "rebase";
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

type MergeQueueHaltCode = "merge_conflict_unresolvable" | "git_error" | "merge_blocked";

// Times the queue rebases a unit whose host base moved while it was being certified, before it stops for a person.
const MAX_BASE_MOVES = 3;

/** The host's base moved under a unit being certified: rebased and checked again, not a git error (ADR-097). */
class BaseMovedError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "BaseMovedError";
  }
}

/** A merge the host refused: typed merge_blocked when its words ask for a person's review or a branch rule (ADR-097), else git_error. */
function mergeHalt(fn: string, r: AdapterResult, prNumber: number | undefined): HaltError {
  const said = gitFailure(r.parsed);
  const waitsFor = mergeRefusal(said);
  return waitsFor !== null ? new HaltError("merge_blocked", mergeBlockedDetail(prNumber, waitsFor, said)) : new HaltError("git_error", adapterFailure(fn, r));
}

export type MergeQueueOutcome =
  | { readonly kind: "merged"; readonly unitId: string; readonly commit: string; readonly mergeCommit?: string; readonly prNumber?: number; readonly rerun: number }
  | { readonly kind: "enqueued"; readonly unitId: string; readonly commit: string; readonly prNumber: number }
  | { readonly kind: "certified_unmerged"; readonly unitId: string; readonly commit: string; readonly rerun: number }
  | { readonly kind: "not_certified"; readonly unitId: string; readonly verdict: CertificateVerdict; readonly rerun: number; readonly detail?: string }
  | { readonly kind: "skipped"; readonly unitId: string; readonly state: string }
  | { readonly kind: "halted"; readonly unitId: string; readonly reason: MergeQueueHaltCode; readonly detail: string };

/** Lowest rank first; ties broken by unitId so the order never depends on input order. */
export function selectNext(candidates: readonly MergeCandidate[]): MergeCandidate | null {
  let best: MergeCandidate | null = null;
  for (const c of candidates) {
    if (best === null || c.rank < best.rank || (c.rank === best.rank && c.unitId < best.unitId)) best = c;
  }
  return best;
}

/** Records not bound to `subject` (base, commit or tree differs, or base missing), or narrow runs — fail closed. */
export function findStaleEvidence(records: readonly EvidenceRecord[], subject: EvidenceSubject, current: { readonly policyDigest?: string; readonly now?: Date } = {}): EvidenceRecord[] {
  return records.filter((r) => r.subject.base !== subject.base || r.subject.commit !== subject.commit || r.subject.tree !== subject.tree
    // An attempt ran only the tests covering its change: the whole check runs here, once, on the merged revision.
    || r.scope === "narrow"
    // Made under another policy, or past its freshness: the certifier would refuse it, so it is rerun now.
    || (current.policyDigest !== undefined && r.producer.policy_digest !== current.policyDigest)
    || (current.now !== undefined && isExpired(r, current.now)));
}

class GitLocalError extends Error {
  constructor(args: readonly string[], detail: string) {
    super(`git ${args.join(" ")} failed: ${detail}`);
    this.name = "GitLocalError";
  }
}

// The remote-tracking prefix of a base on the git host (`origin/main`), as the loop passes it.
const REMOTE_PREFIX = "origin/";

class HaltError extends Error {
  constructor(
    readonly reason: MergeQueueHaltCode,
    detail: string,
  ) {
    super(detail);
    this.name = "HaltError";
  }
}

function git(cwd: string, args: readonly string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: LOCAL_GIT_TIMEOUT_MS });
  if (r.status !== 0) throw new GitLocalError(args, (r.stderr || r.error?.message || `exit ${String(r.status)}`).trim());
  return r.stdout.trim();
}

function isMidRebase(worktree: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((dir) => existsSync(resolve(worktree, git(worktree, ["rev-parse", "--git-path", dir]))));
}

function adapterOpts(opts: MergeQueueOptions) {
  return {
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
  };
}

type AdapterJson = { ok?: boolean; reason?: string; detail?: string; merge_commit?: string } | undefined;

type AdapterResult = { parsed: AdapterJson; exitCode: number | null };

async function adapter(opts: MergeQueueOptions, fn: string, args: readonly string[], repoRoot: string, timeoutMs: number): Promise<AdapterResult> {
  try {
    const result = await callAdapter({ category: "git", impl: opts.gitImpl, fn, args: [...args], repoRoot, timeoutMs, ...adapterOpts(opts) });
    return { parsed: result.parsed as AdapterJson, exitCode: result.exitCode };
  } catch (err) {
    if (err instanceof AdapterError) throw new HaltError("git_error", err.message);
    throw err;
  }
}

function adapterFailure(fn: string, r: AdapterResult): string {
  return `${fn} failed: ${gitFailure(r.parsed)} (exit ${String(r.exitCode)})`;
}

type RebaseResult = { readonly kind: "rebased" } | { readonly kind: "conflict"; readonly detail: string };

// tera_git_rebase does not abort on failure; this never leaves the
// worktree mid-rebase, and a failing abort is itself a typed git_error.
async function rebaseOnce(opts: MergeQueueOptions, worktree: string, baseSha: string): Promise<RebaseResult> {
  let r: AdapterResult | undefined;
  let thrown: unknown;
  try {
    r = await adapter(opts, "tera_git_rebase", ["--onto", baseSha], worktree, REBASE_ADAPTER_TIMEOUT_MS);
  } catch (err) {
    thrown = err;
  }
  let midRebase: boolean;
  try {
    midRebase = isMidRebase(worktree);
    if (midRebase) git(worktree, ["rebase", "--abort"]);
  } catch (err) {
    throw new HaltError("git_error", `could not abort a failed rebase: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (thrown !== undefined) throw thrown;
  if (r!.parsed?.ok === true && r!.exitCode === 0) return { kind: "rebased" };
  if (r!.parsed?.ok === false && r!.parsed.reason === "not_configured") {
    throw new HaltError("git_error", "git host adapter cannot rebase (tera_git_rebase not_configured); the local queue cannot certify an unrebased subject");
  }
  const detail = adapterFailure("tera_git_rebase", r!);
  if (midRebase) return { kind: "conflict", detail };
  throw new HaltError("git_error", detail);
}

async function resolveOnce(opts: MergeQueueOptions, ctx: ConflictContext): Promise<boolean> {
  if (opts.resolveConflict === undefined) return false;
  const timeoutMs = opts.resolveConflictTimeoutMs ?? DEFAULT_RESOLVE_CONFLICT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((res) => {
    timer = setTimeout(() => res(false), timeoutMs);
  });
  try {
    return await Promise.race([opts.resolveConflict(ctx).then(() => true), timedOut]);
  } catch {
    // A throwing resolver is an unresolved conflict; the HALT carries the rebase detail.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function halt(opts: MergeQueueOptions, unitId: string, reason: MergeQueueHaltCode, detail: string): MergeQueueOutcome {
  writeHaltLogEntry(opts.consumerRoot, { failureMode: reason, traceId: opts.registry.runTraceId, context: { unit_id: unitId, detail } });
  // A typed HALT, so the floor shows its code and the recovery guardrails.md names for it, not a bare stop.
  opts.registry.recordHalt(unitId, { code: reason }, opts.writer);
  return { kind: "halted", unitId, reason, detail };
}

async function processHost(opts: MergeQueueOptions, c: MergeCandidate): Promise<MergeQueueOutcome> {
  if (c.prNumber === undefined) throw new HaltError("git_error", "host merge queue selected but the unit has no PR");
  const head = git(c.worktree, ["rev-parse", "HEAD"]);
  const r = await adapter(
    opts,
    "tera_git_pr_merge",
    [String(c.prNumber), opts.mergeStrategy ?? "squash", "--auto", "--match-head-commit", head],
    opts.repoRoot,
    MERGE_ADAPTER_TIMEOUT_MS,
  );
  if (r.parsed?.ok !== true || r.exitCode !== 0) throw mergeHalt("tera_git_pr_merge", r, c.prNumber);
  return { kind: "enqueued", unitId: c.unitId, commit: head, prNumber: c.prNumber };
}

async function processLocal(opts: MergeQueueOptions, c: MergeCandidate): Promise<MergeQueueOutcome> {
  const { registry, writer } = opts;
  const { unitId, worktree } = c;

  const baseSha = git(worktree, ["rev-parse", "--verify", `${opts.base}^{commit}`]);

  let rebase = await rebaseOnce(opts, worktree, baseSha);
  if (rebase.kind === "conflict") {
    const resolved = await resolveOnce(opts, { unitId, worktree, baseSha, detail: rebase.detail });
    if (!resolved) throw new HaltError("merge_conflict_unresolvable", rebase.detail);
    rebase = await rebaseOnce(opts, worktree, baseSha);
    if (rebase.kind === "conflict") throw new HaltError("merge_conflict_unresolvable", rebase.detail);
  }

  const subject: EvidenceSubject = { commit: git(worktree, ["rev-parse", "HEAD"]), tree: git(worktree, ["rev-parse", "HEAD^{tree}"]), base: baseSha };
  registry.recordUnitEvent(unitId, "merge.rebased", { base: subject.base, head: subject.commit }, writer);

  const records = await opts.evidence.listForUnit(unitId);
  const stale = new Set(findStaleEvidence(records, subject, { ...(opts.evidence.policyDigest !== undefined ? { policyDigest: opts.evidence.policyDigest } : {}), now: new Date() }));
  const finalEvidence: EvidenceRecord[] = [];
  for (const record of records) {
    if (!stale.has(record)) {
      finalEvidence.push(record);
      continue;
    }
    if (opts.evidence.wanted && !opts.evidence.wanted(record)) continue;
    const reason = record.subject.base !== subject.base ? "base_changed" : record.scope === "narrow" ? "narrow_run" : "input_changed";
    registry.recordUnitEvent(unitId, "gate.invalidated", { gate_id: record.gate_id, evidence_id: record.evidence_id, reason }, writer);
    const rerun = await opts.evidence.rerun(record, subject);
    const bound = rerun.gate_id === record.gate_id && rerun.subject.commit === subject.commit && rerun.subject.tree === subject.tree && rerun.subject.base === subject.base;
    if (!bound) {
      // Never certify on a rerun bound to some other revision or gate.
      return { kind: "not_certified", unitId, verdict: "FAILED", rerun: stale.size, detail: `rerun of ${record.gate_id} returned evidence not bound to the rebased subject` };
    }
    registry.recordUnitEvent(unitId, "gate.finished", { gate_id: rerun.gate_id, outcome: rerun.outcome, evidence_id: rerun.evidence_id }, writer);
    finalEvidence.push(rerun);
  }

  // The host's base, read again after the reruns (CI on a rebased commit takes minutes): moved meanwhile, the unit is
  // rebased onto it and checked again before anything is certified (ADR-097).
  const hostBase = c.prNumber !== undefined && opts.base.startsWith(REMOTE_PREFIX) ? opts.base.slice(REMOTE_PREFIX.length) : null;
  const baseMoved = (): boolean => {
    if (hostBase === null) return false;
    git(worktree, ["fetch", "-q", "origin", hostBase]);
    return git(worktree, ["rev-parse", "--verify", `${opts.base}^{commit}`]) !== baseSha;
  };
  if (baseMoved()) throw new BaseMovedError(`${hostBase} moved on the host while the unit's checks ran again`);

  const verdict = await opts.certifier.certify(unitId, subject, finalEvidence);
  if (verdict !== "CERTIFIED") return { kind: "not_certified", unitId, verdict, rerun: stale.size };

  if (c.prNumber === undefined) {
    if (!opts.fastForwardBase) return { kind: "certified_unmerged", unitId, commit: subject.commit, rerun: stale.size };
    fastForward(opts.consumerRoot, opts.base, baseSha, subject.commit);
    registry.recordUnitEvent(unitId, "merge.merged", { commit: subject.commit }, writer);
    return { kind: "merged", unitId, commit: subject.commit, rerun: stale.size };
  }

  // The host's base must still be the one this subject was certified on: a merge there meanwhile, by a person or the host, would land it on a base it was never checked against.
  if (baseMoved()) throw new HaltError("git_error", `${hostBase} moved on the host while the unit was being certified; resuming it rebases onto the new ${hostBase} and checks it again`);

  // Lease on the head we last published (the tracking ref `git push`
  // updates), not the local pre-rebase HEAD — an earlier uncertified pass
  // may already have rebased this worktree without pushing.
  const publishedHead = git(worktree, ["rev-parse", "--verify", `refs/remotes/origin/${c.branch}`]);
  const push = await adapter(opts, "tera_git_branch_push", [c.branch, `--force-with-lease=${publishedHead}`], worktree, PUSH_ADAPTER_TIMEOUT_MS);
  if (push.parsed?.ok !== true || push.exitCode !== 0) throw new HaltError("git_error", adapterFailure("tera_git_branch_push", push));

  const merge = await adapter(
    opts,
    "tera_git_pr_merge",
    [String(c.prNumber), opts.mergeStrategy ?? "squash", "--match-head-commit", subject.commit],
    opts.repoRoot,
    MERGE_ADAPTER_TIMEOUT_MS,
  );
  if (merge.parsed?.ok !== true || merge.exitCode !== 0) throw mergeHalt("tera_git_pr_merge", merge, c.prNumber);
  const mergeCommit = typeof merge.parsed.merge_commit === "string" && merge.parsed.merge_commit.length > 0 ? merge.parsed.merge_commit : undefined;

  registry.recordUnitEvent(unitId, "merge.merged", { commit: subject.commit, pr_number: c.prNumber, ...(mergeCommit ? { merge_commit: mergeCommit } : {}) }, writer);
  return { kind: "merged", unitId, commit: subject.commit, prNumber: c.prNumber, rerun: stale.size, ...(mergeCommit ? { mergeCommit } : {}) };
}

/** Moves `base` to the certified `commit`, or halts git_error when someone moved it meanwhile. */
function fastForward(repoRoot: string, base: string, expected: string, commit: string): void {
  if (!fastForwardBranch(repoRoot, base, expected, commit)) throw new HaltError("git_error", `${base} moved while the unit was being certified; the next pass rebases onto it`);
}

/**
 * Processes one candidate end to end (design.md §11.5 steps 1–5, minus
 * post-merge revert). Only a unit at `verifying` is processed; any other
 * state is `skipped` before any event. Returns `merged`, `enqueued` (host
 * mode), `certified_unmerged` (no PR system), `not_certified` (fail
 * closed; nothing pushed or merged) or `halted` (`merge_conflict_unresolvable`
 * or `git_error`, with a halt-log entry on the run's trace and the unit
 * moved to `halted`). Errors thrown by the evidence or certifier ports
 * before certification propagate unchanged; any git failure is a HALT.
 */
export async function processMergeCandidate(opts: MergeQueueOptions, c: MergeCandidate): Promise<MergeQueueOutcome> {
  const state = opts.registry.unit(c.unitId)?.state ?? "queued";
  if (state !== "verifying") return { kind: "skipped", unitId: c.unitId, state };

  opts.registry.recordUnitEvent(c.unitId, "merge.queued", { rank: c.rank }, opts.writer);
  try {
    if (opts.mode === "host") return await processHost(opts, c);
    // A base that moved while the unit was certified is rebased onto and checked again, a few times, before a person is asked (ADR-097).
    for (let moved = 0; ; moved++) {
      try {
        return await processLocal(opts, c);
      } catch (err) {
        if (!(err instanceof BaseMovedError)) throw err;
        if (moved + 1 >= MAX_BASE_MOVES) throw new HaltError("git_error", `${err.message} ${MAX_BASE_MOVES} times in a row; resuming it rebases onto the newest base and checks it again`);
      }
    }
  } catch (err) {
    if (err instanceof HaltError) return halt(opts, c.unitId, err.reason, err.message);
    if (err instanceof GitLocalError) return halt(opts, c.unitId, "git_error", err.message);
    throw err;
  }
}

/** Processes the lowest-rank candidate; `null` for an empty queue. */
export async function processNextMergeCandidate(opts: MergeQueueOptions): Promise<MergeQueueOutcome | null> {
  const next = selectNext(opts.candidates);
  return next === null ? null : processMergeCandidate(opts, next);
}

/** Processes every candidate once, in `selectNext` order, so a `not_certified` unit never blocks higher ranks. */
export async function drainMergeQueue(opts: MergeQueueOptions): Promise<MergeQueueOutcome[]> {
  const remaining = [...opts.candidates];
  const outcomes: MergeQueueOutcome[] = [];
  for (let next = selectNext(remaining); next !== null; next = selectNext(remaining)) {
    remaining.splice(remaining.indexOf(next), 1);
    outcomes.push(await processMergeCandidate(opts, next));
  }
  return outcomes;
}
