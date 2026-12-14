// Which of a PR's failing CI checks fail on its base as well (
// ADR-066 D8): certified on the repository's own CI, a check the default
// branch already fails is not the change's to fix. The base's result is its
// own check runs; a merge commit has none, so it is the runs of the pull
// request merged as that commit, when its head has the base's tree (the same
// code). A base whose result cannot be found is no excuse: every failure
// stays the change's.

import { spawnSync } from "node:child_process";

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callAdapter } from "../adapters/loader.ts";
import { parseDiagnostics } from "../evidence/diagnostics.ts";
import type { StepResult } from "../evidence/command-gate.ts";
import { failureKeys } from "./baseline.ts";
import type { HostCheckRun } from "../evidence/ci-ingest.ts";
import { comparison } from "../certify/exception.ts";
import type { PayloadGateComparedWithBase } from "../types/generated/events/gate-compared-with-base.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// One host API call; the loader's default adapter budget.
const ADAPTER_TIMEOUT_MS = 60_000;

export interface CiBaselineOptions {
  /** A clone whose `origin` is the git host repository (the unit's worktree). */
  readonly repoRoot: string;
  readonly gitHost: string;
  /** The ref the unit branched from on the host, e.g. origin/dev. */
  readonly baseRef: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Told what was compared for each check excused as the base's, so a baseline exception is judged on it. */
  readonly onCompared?: (compared: PayloadGateComparedWithBase) => void;
}

const git = (cwd: string, args: readonly string[]): string | null => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** The completed check runs that stand for `commit`'s own, or null when none can be found. */
export async function runsOf(o: CiBaselineOptions, commit: string): Promise<readonly HostCheckRun[] | null> {
  const call = (fn: string, args: readonly string[]) => callAdapter({ category: "git", impl: o.gitHost, fn, args: [...args], repoRoot: o.repoRoot, timeoutMs: ADAPTER_TIMEOUT_MS, ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}) });
  const completed = async (sha: string): Promise<HostCheckRun[] | null> => {
    const r = (await call("tera_git_commit_check_runs", [sha])).parsed as { ok?: boolean; check_runs?: HostCheckRun[] } | undefined;
    if (r?.ok !== true) return null;
    return (r.check_runs ?? []).filter((c) => c.status === "completed");
  };
  const own = await completed(commit);
  if (own && own.length > 0) return own;
  const pull = (await call("tera_git_commit_pull_head", [commit])).parsed as { ok?: boolean; found?: boolean; head_sha?: string; head_tree?: string } | undefined;
  if (pull?.ok !== true || pull.found !== true || !pull.head_sha || !pull.head_tree) return null;
  // Only the same code stands for the base: the merged head's tree must be the base's.
  if (git(o.repoRoot, ["rev-parse", `${commit}^{tree}`]) !== pull.head_tree) return null;
  return completed(pull.head_sha);
}

/**
 * The names in `failing` whose check also failed on the unit's base; empty
 * when the base's result cannot be found. When the host gives both runs'
 * detail (each step's outcome, the errors in the job's log), a check is the
 * base's only if every failure it shows with the change the base shows too
 * (ADR-066 D10); a new error or a newly failing step makes it the change's.
 * Never throws for a host that cannot be read: then nothing is excused.
 */
export async function failingOnBase(o: CiBaselineOptions, failing: readonly string[]): Promise<readonly string[]> {
  if (failing.length === 0) return [];
  const base = git(o.repoRoot, ["merge-base", "HEAD", o.baseRef]);
  const head = git(o.repoRoot, ["rev-parse", "HEAD"]);
  if (!base || !head) return [];
  try {
    const runs = await runsOf(o, base);
    if (!runs) return [];
    const failedOnBase = new Map(runs.filter((r) => r.conclusion === "failure").map((r) => [r.name, r]));
    const candidates = failing.filter((name) => failedOnBase.has(name));
    if (candidates.length === 0) return [];
    const unitRuns = new Map(((await runsOf(o, head)) ?? []).map((r) => [r.name, r]));
    const excused: string[] = [];
    for (const name of candidates) {
      const mine = unitRuns.get(name);
      const [unitKeys, baseKeys] = mine ? await Promise.all([ciFailures(o, mine), ciFailures(o, failedOnBase.get(name)!)]) : [undefined, undefined];
      // Without both runs' detail, the check as a whole failing on the base excuses it (D8); with it, only failures the base shows too.
      if (!unitKeys || !baseKeys || unitKeys.every((k) => baseKeys.includes(k))) {
        excused.push(name);
        const tree = git(o.repoRoot, ["rev-parse", `${head}^{tree}`]);
        if (tree) o.onCompared?.(comparison(name, { commit: head, tree, base }, unitKeys && baseKeys ? unitKeys : undefined, unitKeys ?? null, baseKeys ?? null));
      }
    }
    return excused;
  } catch {
    // A host that cannot be read now is not evidence about the base: every failure stays the change's.
    return [];
  }
}

// A job log's lines start with the time GitHub wrote them.
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;
// A job log larger than this is read no further for errors.
const MAX_LOG_BYTES = 8 * 1024 * 1024;

/** What a CI run shows failing: its failing steps (the jobs API) and the errors in its job log; undefined with neither. */
async function ciFailures(o: CiBaselineOptions, run: HostCheckRun): Promise<string[] | undefined> {
  const call = (fn: string, args: readonly string[]) => callAdapter({ category: "git", impl: o.gitHost, fn, args: [...args], repoRoot: o.repoRoot, timeoutMs: ADAPTER_TIMEOUT_MS, ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}) });
  const stepsBody = (await call("tera_git_job_steps", [String(run.id)])).parsed as { ok?: boolean; steps?: { name?: string; conclusion?: string | null }[] } | undefined;
  const steps: StepResult[] | undefined = stepsBody?.ok === true ? (stepsBody.steps ?? []).map((s) => ({ name: String(s.name ?? ""), outcome: s.conclusion === "failure" ? "FAIL" : s.conclusion === "success" ? "PASS" : "NOT_RUN", exit_code: null })) : undefined;
  const dir = mkdtempSync(join(tmpdir(), "tera-ci-log-"));
  try {
    const path = join(dir, "job.log");
    const logBody = (await call("tera_git_check_run_log", [String(run.id), path])).parsed as { ok?: boolean; available?: boolean } | undefined;
    const log = logBody?.available === true && existsSync(path) && statSync(path).size <= MAX_LOG_BYTES ? readFileSync(path, "utf8") : "";
    const diagnostics = parseDiagnostics(log.split("\n").map((l) => l.replace(LOG_TIMESTAMP, "")).join("\n")).map((d) => ({ step: null, ...d }));
    return failureKeys({ ...(steps ? { steps } : {}), diagnostics });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Fetching the default branch from the git host; a network call.
const FETCH_TIMEOUT_MS = 120_000;

/** Whether the default branch has moved past a unit's base, and how `gate` fared on its new head. */
export type BaseAdvance =
  | { readonly moved: false; readonly detail: string }
  | { readonly moved: true; readonly head: string; readonly gate: "pass" | "fail" | "unknown" };

export interface BaseAdvanceOptions {
  /** The project's own repository, where unit branches live. */
  readonly repoRoot: string;
  readonly gitHost: string;
  readonly defaultBase: string;
  readonly branch: string;
  /** The required check the unit halted on, when the halt named one. */
  readonly gate: string | null;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Reads, for a unit halted baseline_failing, whether the default branch has
 * new commits since the unit's base and, on a git host, whether `gate`
 * passed in the CI run that stands for the new head. Local checks are not
 * run here: the continued unit re-checks before its agent is asked.
 */
export async function baseAdvance(o: BaseAdvanceOptions): Promise<BaseAdvance> {
  const onHost = o.gitHost !== "none";
  if (onHost && spawnSync("git", ["fetch", "-q", "origin", o.defaultBase], { cwd: o.repoRoot, encoding: "utf8", timeout: FETCH_TIMEOUT_MS }).status !== 0) {
    return { moved: false, detail: `could not fetch ${o.defaultBase} from the git host` };
  }
  const baseRef = onHost ? `origin/${o.defaultBase}` : o.defaultBase;
  const head = git(o.repoRoot, ["rev-parse", baseRef]);
  const unitRef = git(o.repoRoot, ["rev-parse", "--verify", "-q", o.branch]) ?? (onHost ? git(o.repoRoot, ["rev-parse", "--verify", "-q", `origin/${o.branch}`]) : null);
  const base = head && unitRef ? git(o.repoRoot, ["merge-base", unitRef, head]) : null;
  if (!head || !base) return { moved: false, detail: `cannot find ${o.branch} or ${baseRef} in this repository` };
  if (base === head) return { moved: false, detail: `${o.defaultBase} has not moved since the unit's base` };
  if (!onHost || o.gate === null) return { moved: true, head, gate: "unknown" };
  try {
    const runs = await runsOf({ repoRoot: o.repoRoot, gitHost: o.gitHost, baseRef, ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}) }, head);
    const run = runs?.find((r) => r.name === o.gate);
    return { moved: true, head, gate: run?.conclusion === "success" ? "pass" : run?.conclusion === "failure" ? "fail" : "unknown" };
  } catch {
    // A host that cannot be read says nothing about the head; the continued unit's re-check decides.
    return { moved: true, head, gate: "unknown" };
  }
}
