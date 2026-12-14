// "Publish" step of the loop (design.md §3.2 step 5, §11.1 step 5;
// W3-RUNNER-006). Pushes the unit's branch and opens the PR, or finds
// the existing one on a retry. The agent never pushes or opens a PR
// itself (CONTRACT.md rule 5, PRD §10.9) — this is the one place that
// does, and only through `tera_git_*` (adapter discipline, root
// CLAUDE.md).
//
// `tera_git_pr_create` itself is NOT idempotent — `gh pr create` errors
// if a PR already exists for the branch — so the idempotency design.md
// describes ("tera_git_pr_open ... or update the existing PR on a
// retry") is implemented here: list first, create only if none exists.

import { spawnSync } from "node:child_process";
import { redactText } from "../harness/redaction.ts";
import { callAdapter, type AdapterCallResult } from "../adapters/loader.ts";

export interface PublishOptions {
  readonly repoRoot: string;
  /** agentic.config.yaml's `project.git_host` (e.g. "github", "none"). */
  readonly gitImpl: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam — see AdapterCallOptions.terafactoryRoot. */
  readonly terafactoryRoot?: string;
}

export interface PublishResult {
  readonly pushed: boolean;
  /** True only for a git host with no PR system (e.g. `none`) — pushing the branch was the whole publish step. */
  readonly skipped: boolean;
  /** True only when this call just created a new PR (vs. finding an existing one). */
  readonly created: boolean;
  readonly prNumber?: number;
  readonly prUrl?: string;
}

export class GitPublishError extends Error {
  constructor(
    message: string,
    readonly reason: string,
    readonly operation: string,
  ) {
    super(message);
    this.name = "GitPublishError";
  }
}

interface AdapterJson {
  readonly ok: boolean;
  readonly reason?: string;
  readonly [key: string]: unknown;
}

// Adapters intentionally exit non-zero alongside a structured `{ok:false,
// reason}` JSON body (e.g. github.sh's `return 1` after printing it) —
// the JSON is the source of truth for outcome, the exit code is not
// checked here. Only a genuinely unparseable response (a crash with no
// JSON at all) is treated as the process's own failure.
function parseOrThrow(result: AdapterCallResult, operation: string): AdapterJson {
  const parsed = result.parsed as AdapterJson | undefined;
  if (!parsed) {
    throw new GitPublishError(`${operation} failed: adapter call produced no parseable JSON (exit ${result.exitCode})`, "adapter_call_failed", operation);
  }
  return parsed;
}

// The adapter's own words a failure carries, redacted: git's last lines say why (a rejected push, an expired token).
const DETAIL_LINES = 3;
const DETAIL_CHARS = 400;

function requireOk(result: AdapterCallResult, operation: string): AdapterJson {
  const parsed = parseOrThrow(result, operation);
  if (parsed.ok !== true) {
    const lines = typeof parsed["detail"] === "string" ? parsed["detail"].split("\n").map((l) => l.trim()).filter((l) => l !== "") : [];
    const said = lines.length > 0 ? `: ${redactText(lines.slice(-DETAIL_LINES).join(" | ")).slice(0, DETAIL_CHARS)}` : "";
    throw new GitPublishError(`${operation} failed: ${parsed.reason ?? "unknown"}${said}`, parsed.reason ?? "unknown", operation);
  }
  return parsed;
}

// git's words for a push refused because the remote branch has commits the local one does not.
const NOT_FAST_FORWARD = /\[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)|Updates were rejected because/;
// ls-remote of one branch on the host answers in seconds.
const LS_REMOTE_TIMEOUT_MS = 30_000;

/**
 * The commit the remote `branch` holds when a push was refused only because
 * that branch went another way and no open PR uses it: a branch an earlier
 * pass of the unit left behind. False otherwise.
 */
async function staleBranch(repoRoot: string, branch: string, pushed: AdapterCallResult, list: () => Promise<AdapterCallResult>): Promise<string | false> {
  const json = pushed.parsed as AdapterJson | undefined;
  const detail = json?.["detail"];
  if (json?.ok !== false || typeof detail !== "string" || !NOT_FAST_FORWARD.test(detail)) return false;
  // A host that cannot say whether a PR is open on it never has its branch replaced.
  const listed = (await list()).parsed as AdapterJson | undefined;
  if (listed?.ok !== true) return false;
  const prs = (listed.prs as { state: string }[] | undefined) ?? [];
  if (prs.some((pr) => pr.state.toUpperCase() === "OPEN")) return false;
  const remote = spawnSync("git", ["ls-remote", "origin", `refs/heads/${branch}`], { cwd: repoRoot, encoding: "utf8", timeout: LS_REMOTE_TIMEOUT_MS });
  const sha = remote.status === 0 ? (remote.stdout.split(/\s/)[0] ?? "") : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : false;
}

/** Pushes `branch`, then finds or creates the PR against `base`. Idempotent — safe to call again on the same unit's retry. */
export async function publishAttempt(opts: PublishOptions): Promise<PublishResult> {
  const call = (fn: string, args: readonly string[]) =>
    callAdapter({
      category: "git",
      impl: opts.gitImpl,
      fn,
      args,
      repoRoot: opts.repoRoot,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
    });

  const pushed = await call("tera_git_branch_push", [opts.branch]);
  const stale = await staleBranch(opts.repoRoot, opts.branch, pushed, () => call("tera_git_pr_list_for_branch", [opts.branch]));
  // The unit's branch left from an earlier pass whose PR is closed is the factory's own: replaced, on a lease on what it holds (ADR-095).
  requireOk(stale ? await call("tera_git_branch_push", [opts.branch, `--force-with-lease=${stale}`]) : pushed, "tera_git_branch_push");

  const listResult = await call("tera_git_pr_list_for_branch", [opts.branch]);
  const listed = parseOrThrow(listResult, "tera_git_pr_list_for_branch");
  if (listed.ok === false && listed.reason === "not_configured") {
    // No PR system to publish to (git=none, or any host without a
    // configured API) — pushing the branch is this host's whole
    // publish step (design.md's account-free path).
    return { pushed: true, skipped: true, created: false };
  }
  if (listed.ok !== true) {
    // The host's own words, redacted and short, so the halt says what to repair.
    const said = typeof listed.detail === "string" && listed.detail.trim() !== "" ? `: ${redactText(listed.detail.trim().split("\n")[0]!).slice(0, 200)}` : "";
    throw new GitPublishError(`tera_git_pr_list_for_branch failed: ${listed.reason ?? "unknown"}${said}`, listed.reason ?? "unknown", "tera_git_pr_list_for_branch");
  }

  const prs = (listed.prs as { number: number; state: string; url: string }[] | undefined) ?? [];
  const existing = prs.find((pr) => pr.state.toUpperCase() === "OPEN");
  if (existing) {
    return { pushed: true, skipped: false, created: false, prNumber: existing.number, prUrl: existing.url };
  }

  const created = requireOk(await call("tera_git_pr_create", [opts.base, opts.branch, opts.title, opts.body]), "tera_git_pr_create");
  return {
    pushed: true,
    skipped: false,
    created: true,
    prNumber: created.pr_number as number,
    prUrl: created.url as string,
  };
}
