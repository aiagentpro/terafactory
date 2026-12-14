// A unit continued after a halt (ADR-067 D2; testbed AW-108): the
// default branch may have moved since it was built, and a pull request that
// conflicts with it gets no CI at all. Before its checks run again it is
// rebased onto the default branch as it is now, a conflict given one bounded
// attempt by the builder as the merge queue gives one, and
// on a git host its branch is pushed with a lease, so the pull request's CI
// runs on the fixed base. Rebase and push go through the git adapter, as the
// merge queue's do.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { callAdapter, type AdapterCallResult } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// Fetching the default branch from the git host; a network call.
const FETCH_TIMEOUT_MS = 120_000;
// A rebase rewrites every commit of the unit's branch; a minute covers a long one.
const REBASE_TIMEOUT_MS = 60_000;
// Pushing the rebased branch; the merge queue's push bound.
const PUSH_TIMEOUT_MS = 120_000;

type AdapterJson = { readonly ok?: boolean; readonly reason?: string; readonly detail?: string } | undefined;
const json = (r: AdapterCallResult | undefined): AdapterJson => r?.parsed as AdapterJson;

// Enough of git's own message to name the cause (a dirty worktree, a conflict) in a halt, kept short for the halt log.
const GIT_DETAIL_CHARS = 500;

/** A git adapter's failure as a halt names it: its reason, then git's own message, redacted. */
export function gitFailure(parsed: { readonly reason?: string; readonly detail?: string } | undefined): string {
  const detail = parsed?.detail ? `: ${redactText(parsed.detail.trim()).slice(0, GIT_DETAIL_CHARS)}` : "";
  return `${parsed?.reason ?? "unparseable output"}${detail}`;
}

export type ContinuedRebase =
  | { readonly kind: "current" }
  | { readonly kind: "rebased"; readonly head: string }
  | { readonly kind: "conflict"; readonly detail: string }
  | { readonly kind: "error"; readonly detail: string };

export interface ContinuedRebaseOptions {
  readonly worktree: string;
  readonly branch: string;
  readonly defaultBase: string;
  readonly gitHost: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** One bounded attempt at a conflict, as the merge queue gives one; it throws when the conflict stays. Without it a conflict is returned. */
  readonly resolve?: (ctx: { readonly worktree: string; readonly baseSha: string; readonly detail: string }) => Promise<void>;
}

function git(cwd: string, args: readonly string[], timeout = GIT_TIMEOUT_MS): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout });
  return { ok: r.status === 0, out: (r.status === 0 ? r.stdout : r.stderr || String(r.status)).trim() };
}

function midRebase(worktree: string): boolean {
  const gitDir = git(worktree, ["rev-parse", "--git-dir"]).out;
  const dir = gitDir.startsWith("/") ? gitDir : join(worktree, gitDir);
  return existsSync(join(dir, "rebase-merge")) || existsSync(join(dir, "rebase-apply"));
}

/** Rebases the worktree's branch onto the default branch's head; never leaves it mid-rebase. */
/** Why a push failed, in the adapter's reason and git's own words. */
export const pushFailure = (body: AdapterJson): string => (body?.reason ? `${body.reason}${body.detail ? ` (${body.detail.trim().split("\n").slice(-3).join("; ")})` : ""}` : "no response");

export async function rebaseContinued(o: ContinuedRebaseOptions): Promise<ContinuedRebase> {
  const onHost = o.gitHost !== "none";
  if (onHost) {
    const fetched = git(o.worktree, ["fetch", "-q", "origin", o.defaultBase], FETCH_TIMEOUT_MS);
    if (!fetched.ok) return { kind: "error", detail: `git fetch origin ${o.defaultBase} failed: ${fetched.out}` };
  }
  const baseRef = onHost ? `origin/${o.defaultBase}` : o.defaultBase;
  const base = git(o.worktree, ["rev-parse", baseRef]);
  if (!base.ok) return { kind: "error", detail: `cannot read ${baseRef}: ${base.out}` };
  if (git(o.worktree, ["merge-base", "--is-ancestor", base.out, "HEAD"]).ok) return { kind: "current" };
  // What the git host holds now, not the local head: a branch an earlier attempt never published is not there, and a lease naming it would refuse the push.
  let published = "";
  if (onHost) {
    const remote = git(o.worktree, ["ls-remote", "origin", `refs/heads/${o.branch}`], FETCH_TIMEOUT_MS);
    if (!remote.ok) return { kind: "error", detail: `git ls-remote origin ${o.branch} failed: ${remote.out}` };
    published = remote.out.split(/\s/)[0] ?? "";
  }
  const call = (fn: string, args: readonly string[], timeoutMs: number): Promise<AdapterCallResult> =>
    callAdapter({ category: "git", impl: o.gitHost, fn, args: [...args], repoRoot: o.worktree, timeoutMs, ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}) });
  let rebased: AdapterCallResult | undefined;
  let thrown: unknown;
  try {
    rebased = await call("tera_git_rebase", ["--onto", base.out], REBASE_TIMEOUT_MS);
  } catch (err) {
    thrown = err;
  }
  const conflicted = midRebase(o.worktree);
  if (conflicted && !git(o.worktree, ["rebase", "--abort"]).ok) return { kind: "error", detail: "could not abort a failed rebase" };
  if (thrown !== undefined) return { kind: "error", detail: `tera_git_rebase failed: ${thrown instanceof Error ? thrown.message : String(thrown)}` };
  if (json(rebased)?.ok !== true) {
    const detail = `rebasing ${o.branch} onto ${baseRef} (${base.out.slice(0, 7)}) failed: ${gitFailure(json(rebased))}`;
    if (!conflicted) return { kind: "error", detail };
    if (!o.resolve) return { kind: "conflict", detail };
    try {
      await o.resolve({ worktree: o.worktree, baseSha: base.out, detail });
    } catch (err) {
      return { kind: "conflict", detail: `${detail}; the attempt to resolve it did not: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const head = git(o.worktree, ["rev-parse", "HEAD"]).out;
  if (onHost) {
    // A lease on what was published: never a blind force push over someone else's commit. Nothing published: a plain push, which only creates the branch.
    const pushed = await call("tera_git_branch_push", published ? [o.branch, `--force-with-lease=${published}`] : [o.branch], PUSH_TIMEOUT_MS);
    if (json(pushed)?.ok !== true) return { kind: "error", detail: `tera_git_branch_push of the rebased ${o.branch} failed: ${pushFailure(json(pushed))}` };
  }
  return { kind: "rebased", head };
}
