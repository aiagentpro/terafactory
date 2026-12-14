// Read-only git facts for the floor (design.md §13.7 header chip and Git
// view). Plain git commands, each with a timeout; nothing here writes to
// the repository, and a repository git cannot read yields nulls, never a
// guess.

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { runtimeDir } from "../runtime/runtime-state.ts";

/** A local git read that takes longer than this is not worth holding a page for (CLAUDE.md E.3). */
export const GIT_READ_TIMEOUT_MS = 10_000;
/** Output larger than this is not a listing the floor shows. */
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export type GitRunner = (args: readonly string[], cwd: string) => string;

export const runGit: GitRunner = (args, cwd) =>
  execFileSync("git", [...args], { cwd, encoding: "utf8", timeout: GIT_READ_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"] });

/** Runs `git`, returning undefined when the repository or ref cannot be read. */
export function tryGit(git: GitRunner, args: readonly string[], cwd: string): string | undefined {
  try {
    return git(args, cwd);
  } catch {
    // Not a repository, no such ref, no upstream: the floor says "not recorded", it does not fail the page.
    return undefined;
  }
}

export interface Worktree {
  readonly path: string;
  readonly branch: string | null;
  readonly head: string;
}

/** Worktrees terafactory made for units (under .terafactory/runtime/worktrees), from `git worktree list --porcelain`. */
export function unitWorktrees(consumerRoot: string, git: GitRunner = runGit): Worktree[] {
  const out = tryGit(git, ["worktree", "list", "--porcelain"], consumerRoot);
  if (out === undefined) return [];
  const root = join(runtimeDir(consumerRoot), "worktrees");
  return out.split("\n\n").map((block) => {
    const line = (k: string): string | undefined => block.split("\n").find((l) => l.startsWith(`${k} `))?.slice(k.length + 1);
    return { path: line("worktree") ?? "", branch: line("branch")?.replace(/^refs\/heads\//, "") ?? null, head: line("HEAD") ?? "" };
  }).filter((w) => w.path.startsWith(root));
}

export interface GitSummary {
  readonly branch: string;
  readonly head: string | null;
  /** Commits ahead of and behind the branch's upstream, or null when it has none. */
  readonly sync: { readonly ahead: number; readonly behind: number; readonly upstream: string } | null;
  readonly worktrees: number;
}

/** The header chip: the default branch, its sync state with its upstream, and open unit worktrees. */
export function gitSummary(consumerRoot: string, defaultBranch: string, git: GitRunner = runGit): GitSummary {
  const head = tryGit(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${defaultBranch}`], consumerRoot)?.trim() || null;
  const upstream = tryGit(git, ["rev-parse", "--abbrev-ref", `${defaultBranch}@{upstream}`], consumerRoot)?.trim();
  let sync: GitSummary["sync"] = null;
  if (upstream) {
    const counts = tryGit(git, ["rev-list", "--left-right", "--count", `${defaultBranch}...${upstream}`], consumerRoot)?.trim().split(/\s+/);
    if (counts?.length === 2) sync = { ahead: Number(counts[0]), behind: Number(counts[1]), upstream };
  }
  return { branch: defaultBranch, head, sync, worktrees: unitWorktrees(consumerRoot, git).length };
}

/** Bytes of patch sent to a page; the file list is always complete. */
export const DIFF_MAX_BYTES = 200_000;

export interface Diff {
  readonly files: readonly { readonly path: string; readonly added: number | null; readonly removed: number | null }[];
  readonly patch: string;
  readonly truncated: boolean;
}

/** Diffs kept per runner; a revision pair never changes, so an entry never goes stale. */
const DIFF_CACHE_MAX = 64;
const REVISION = /^[0-9a-f]{7,64}$/;
const diffCaches = new WeakMap<GitRunner, Map<string, Diff>>();
const execFileAsync = promisify(execFile);

type DiffRange = { readonly base: string; readonly head: string } | { readonly commit: string };

/** The cache key of a range made only of commit ids (a branch name moves, so it has none). */
function diffKey(consumerRoot: string, range: DiffRange): string | undefined {
  const revs = "commit" in range ? [range.commit] : [range.base, range.head];
  if (!revs.every((r) => REVISION.test(r))) return undefined;
  return `${consumerRoot}\0${revs.join("..")}`;
}

function remember(git: GitRunner, key: string, diff: Diff): void {
  let cache = diffCaches.get(git);
  if (!cache) diffCaches.set(git, (cache = new Map()));
  cache.delete(key);
  cache.set(key, diff);
  if (cache.size > DIFF_CACHE_MAX) cache.delete(cache.keys().next().value as string);
}

function diffOf(numstat: string, patch: string): Diff {
  const files = numstat.split("\n").filter(Boolean).map((l) => {
    const [a, r, ...p] = l.split("\t");
    return { path: p.join("\t"), added: a === "-" ? null : Number(a), removed: r === "-" ? null : Number(r) };
  });
  const truncated = Buffer.byteLength(patch) > DIFF_MAX_BYTES;
  return { files, patch: truncated ? patch.slice(0, DIFF_MAX_BYTES) : patch, truncated };
}

const diffArgs = (range: DiffRange): string[] => ("commit" in range ? ["show", "--format=", range.commit] : ["diff", range.base, range.head]);
const withNumstat = (args: readonly string[]): string[] => [...args.slice(0, -1), "--numstat", ...args.slice(-1)];

/** The files and patch of `range` (`base..head`, or one commit's own change), or undefined when git cannot produce it. */
export function readDiff(consumerRoot: string, range: DiffRange, git: GitRunner = runGit): Diff | undefined {
  const key = diffKey(consumerRoot, range);
  const kept = key === undefined ? undefined : diffCaches.get(git)?.get(key);
  if (kept) return kept;
  const args = diffArgs(range);
  const numstat = tryGit(git, withNumstat(args), consumerRoot);
  const patch = tryGit(git, args, consumerRoot);
  if (numstat === undefined || patch === undefined) return undefined;
  const diff = diffOf(numstat, patch);
  if (key !== undefined) remember(git, key, diff);
  return diff;
}

/**
 * Computes `range` with git off the event loop and keeps it, so the
 * synchronous readDiff that follows answers from memory. Nothing
 * happens for a revision that is not a commit id, one already kept, or one git
 * cannot read; readDiff then does what it did before.
 */
export async function prefetchDiff(consumerRoot: string, range: DiffRange, git: GitRunner = runGit): Promise<void> {
  const key = diffKey(consumerRoot, range);
  if (key === undefined || diffCaches.get(git)?.has(key)) return;
  const run = async (args: readonly string[]): Promise<string | undefined> => {
    try {
      return (await execFileAsync("git", [...args], { cwd: consumerRoot, encoding: "utf8", timeout: GIT_READ_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER })).stdout;
    } catch {
      // Not in this checkout (a remote runner's commit, a pruned branch): readDiff says "not recorded".
      return undefined;
    }
  };
  const args = diffArgs(range);
  const [numstat, patch] = await Promise.all([run(withNumstat(args)), run(args)]);
  if (numstat !== undefined && patch !== undefined) remember(git, key, diffOf(numstat, patch));
}
