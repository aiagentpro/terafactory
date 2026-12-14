// What the repository's own CI did on its default branch (ADR-091):
// the proof samples the tests, so it cannot say whether the whole suite
// passes, and the CI already ran it. This reads the head commit's check runs
// through the git adapter, as the comparison for a halted ticket does, and
// reports which checks pass and which fail. terafactory's own checks are not
// the repository's CI. Nothing here throws for a host that cannot be read:
// the answer is then "unavailable", with the reason.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdapterError, callAdapter } from "../adapters/loader.ts";
import type { HostCheckRun } from "../evidence/ci-ingest.ts";
import { failureExcerpt } from "../evidence/log-excerpt.ts";
import { redactText } from "../harness/redaction.ts";
import { runsOf } from "../loop/ci-baseline.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// A check's own words, kept short enough for a finding and a story.
const SUMMARY_CHARS = 400;
// Conclusions a host gives for a check that did not succeed; the rest (success, neutral, skipped) did not fail.
const FAILED: ReadonlySet<string> = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale", "error"]);
// terafactory's own status checks sit on the same commit and are not the repository's CI.
const OWN_CHECK_PREFIX = "terafactory/";
// Only this many failing checks have their job log read, each bounded: a story carries what names the failure, not the log.
const MAX_LOGGED_CHECKS = 5;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
// One host call, a log download included.
const ADAPTER_TIMEOUT_MS = 60_000;

export interface CiFailure {
  readonly name: string;
  readonly conclusion: string;
  readonly url: string | null;
  readonly summary: string;
  /** The lines of the job's log that name what failed (a test, its error, the runner's counts), redacted and bounded; empty when the host serves no log. */
  readonly log_excerpt: readonly string[];
}

export type CiRead =
  | { readonly state: "read"; readonly commit: string; readonly passing: number; readonly failing: readonly CiFailure[] }
  | { readonly state: "unavailable"; readonly reason: string };

export interface CiReadOptions {
  /** A clone whose `origin` is the git host repository. */
  readonly root: string;
  readonly gitHost: string;
  readonly base: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam: the runs of a commit, in place of the host. */
  readonly runs?: (commit: string) => Promise<readonly HostCheckRun[] | null>;
  /** Test seam: a check run's job log, in place of the host; null when none is served. */
  readonly logOf?: (checkRunId: number) => Promise<string | null>;
  /** Test seam: the commit's statuses, in place of the host; null when they cannot be read. */
  readonly statuses?: (commit: string) => Promise<readonly CommitStatus[] | null>;
}

/** A status a CI outside the host's checks reported for a commit, as `tera_git_commit_statuses` gives it. */
export interface CommitStatus {
  readonly context: string;
  readonly state: string;
  readonly description: string | null;
  readonly target_url: string | null;
  readonly updated_at?: string | null;
}

// A status's state as a check run's: pending is not done; error is a failure of its own kind.
const STATUS_CONCLUSION: Readonly<Record<string, string>> = { success: "success", failure: "failure", error: "error" };

/** Statuses as check runs, each with an id no check run has, so no job log is asked for one. */
function statusRuns(statuses: readonly CommitStatus[], commit: string): HostCheckRun[] {
  return statuses.map((st, i) => ({
    id: -(i + 1), name: st.context, head_sha: commit, status: STATUS_CONCLUSION[st.state] ? "completed" : "in_progress", conclusion: STATUS_CONCLUSION[st.state] ?? null,
    started_at: null, completed_at: st.updated_at ?? null, details_url: st.target_url, html_url: st.target_url, app: "commit-status", output: { title: st.description, summary: null, text: null },
  }));
}

/** The commit's statuses from the host, or null when they cannot be read: the check runs still say what they say. */
async function hostStatuses(o: CiReadOptions, commit: string): Promise<readonly CommitStatus[] | null> {
  try {
    const r = await callAdapter({ category: "git", impl: o.gitHost, fn: "tera_git_commit_statuses", args: [commit], repoRoot: o.root, timeoutMs: ADAPTER_TIMEOUT_MS, ...(o.terafactoryRoot ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env ? { env: o.env } : {}) });
    const body = r.parsed as { ok?: boolean; statuses?: CommitStatus[] } | undefined;
    return body?.ok === true ? body.statuses ?? [] : null;
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return null;
  }
}

/** A check run's job log from the host: GitHub serves one for an Actions job, and nothing for another app's check. */
async function hostLog(o: CiReadOptions, checkRunId: number): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "tera-ci-log-"));
  try {
    const path = join(dir, "job.log");
    const r = await callAdapter({ category: "git", impl: o.gitHost, fn: "tera_git_check_run_log", args: [String(checkRunId), path], repoRoot: o.root, timeoutMs: ADAPTER_TIMEOUT_MS, ...(o.terafactoryRoot ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env ? { env: o.env } : {}) });
    const body = r.parsed as { ok?: boolean; available?: boolean } | undefined;
    return body?.available === true && existsSync(path) && statSync(path).size <= MAX_LOG_BYTES ? readFileSync(path, "utf8") : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const git = (cwd: string, args: readonly string[]): string | null => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** The default branch's head as the host has it, else the local branch. */
function headOf(root: string, base: string): string | null {
  return git(root, ["rev-parse", "--verify", "--quiet", `origin/${base}`]) ?? git(root, ["rev-parse", "--verify", "--quiet", base]);
}

/** Each check's newest run, as the host's own status counts it: a re-run of the same check on the commit replaces the one before. */
function newestPerName(runs: readonly HostCheckRun[]): HostCheckRun[] {
  const newest = new Map<string, HostCheckRun>();
  for (const r of runs) if ((newest.get(r.name)?.id ?? -Infinity) < r.id) newest.set(r.name, r);
  return [...newest.values()];
}

/** What the repository's CI shows at the head of its default branch, or why that could not be read. */
export async function readDefaultBranchCi(o: CiReadOptions): Promise<CiRead> {
  if (!o.runs && o.gitHost === "none") return { state: "unavailable", reason: "no git host is connected, so there is no CI to read" };
  const commit = headOf(o.root, o.base);
  if (!commit) return { state: "unavailable", reason: `${o.base} has no commit here to read the CI of` };
  const short = commit.slice(0, 7);
  let runs: readonly HostCheckRun[] | null;
  try {
    runs = o.runs
      ? await o.runs(commit)
      : await runsOf({ repoRoot: o.root, gitHost: o.gitHost, baseRef: `origin/${o.base}`, ...(o.terafactoryRoot ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env ? { env: o.env } : {}) }, commit);
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    return { state: "unavailable", reason: `the host's check runs for ${short} could not be read: ${redactText(err.message).slice(0, 200)}` };
  }
  // CI that reports statuses rather than check runs counts too; a check run of the same name keeps its place.
  const statuses = o.statuses ? await o.statuses(commit) : o.runs ? null : await hostStatuses(o, commit);
  const named = new Set((runs ?? []).map((r) => r.name));
  const all = [...(runs ?? []), ...statusRuns((statuses ?? []).filter((st) => !named.has(st.context)), commit)];
  const own = newestPerName(all.filter((r) => r.status === "completed" && !r.name.startsWith(OWN_CHECK_PREFIX)));
  if (own.length === 0) return { state: "unavailable", reason: `the host holds no completed CI check run or status for ${short}` };
  const failing = own.filter((r) => r.conclusion !== null && FAILED.has(r.conclusion));
  const failures: CiFailure[] = [];
  for (const [i, r] of failing.entries()) {
    // A log that cannot be read leaves the failure as the check's own words and link: never a reason to say the CI is unreadable.
    let excerpt: string[] = [];
    if (i < MAX_LOGGED_CHECKS && r.id > 0) {
      try {
        const log = o.logOf ? await o.logOf(r.id) : await hostLog(o, r.id);
        if (log) excerpt = failureExcerpt(log);
      } catch (err) {
        if (!(err instanceof AdapterError)) throw err;
      }
    }
    failures.push({
      name: r.name,
      conclusion: r.conclusion!,
      url: r.html_url ?? r.details_url,
      summary: redactText([r.output?.title, r.output?.summary].filter((t): t is string => typeof t === "string" && t.trim() !== "").join(": ")).slice(0, SUMMARY_CHARS),
      log_excerpt: excerpt,
    });
  }
  return { state: "read", commit, passing: own.length - failing.length, failing: failures };
}
