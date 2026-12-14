// A fresh ticket starts from the default branch as the git host has it
// (FR-LOOP-03). The local ref lags whenever pull requests merge on the host —
// people's, or the factory's own while the checkout sits on a policy branch —
// and a ticket cut from it builds on old code, conflicts with what merged,
// and its pull request never gets CI (testbed AW-108, 2026-10-03).

import { spawnSync } from "node:child_process";

// Local git on an existing clone; 30 s covers a cold, large repository.
const LOCAL_GIT_TIMEOUT_MS = 30_000;

export type BaseSync =
  | { readonly kind: "current" }
  | { readonly kind: "fast_forwarded"; readonly from: string; readonly to: string }
  /** The local branch has commits the host does not: someone's own work, never moved or discarded. */
  | { readonly kind: "diverged" }
  | { readonly kind: "failed"; readonly detail: string };

function git(cwd: string, args: readonly string[], timeout = LOCAL_GIT_TIMEOUT_MS): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout });
  return { ok: r.status === 0, out: (r.status === 0 ? r.stdout : r.stderr || String(r.status)).trim() };
}

/**
 * Brings `base` in `repoRoot` up to `origin/<base>` by a fast forward only:
 * with `base` checked out the working tree follows (`merge --ff-only`, which
 * refuses to overwrite local edits), otherwise the ref moves by
 * compare-and-swap. Fetches first, within `fetchTimeoutMs`; without an
 * `origin` remote there is nothing to catch up with.
 */
export function syncBaseWithHost(repoRoot: string, base: string, fetchTimeoutMs: number): BaseSync {
  // No origin to fetch from: the local branch is the only one there is.
  if (!git(repoRoot, ["remote", "get-url", "origin"]).ok) return { kind: "current" };
  const fetched = git(repoRoot, ["fetch", "-q", "origin", base], fetchTimeoutMs);
  if (!fetched.ok) return { kind: "failed", detail: `git fetch origin ${base} failed: ${fetched.out}` };
  const local = git(repoRoot, ["rev-parse", "--verify", `refs/heads/${base}`]);
  const host = git(repoRoot, ["rev-parse", "--verify", `refs/remotes/origin/${base}`]);
  if (!host.ok) return { kind: "failed", detail: `cannot read origin/${base}: ${host.out}` };
  // No local branch yet: make it at the host's head.
  if (!local.ok) {
    const made = git(repoRoot, ["branch", base, host.out]);
    return made.ok ? { kind: "fast_forwarded", from: "", to: host.out } : { kind: "failed", detail: `could not make ${base} at origin/${base}: ${made.out}` };
  }
  if (local.out === host.out) return { kind: "current" };
  if (!git(repoRoot, ["merge-base", "--is-ancestor", local.out, host.out]).ok) return { kind: "diverged" };
  const current = git(repoRoot, ["branch", "--show-current"]).out;
  const moved = current === base ? git(repoRoot, ["merge", "-q", "--ff-only", host.out]) : git(repoRoot, ["update-ref", `refs/heads/${base}`, host.out, local.out]);
  if (!moved.ok) return { kind: "failed", detail: `could not fast-forward ${base} to origin/${base}${current === base ? " in the checkout" : ""}: ${moved.out}` };
  return { kind: "fast_forwarded", from: local.out, to: host.out };
}
