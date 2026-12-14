// Moving a branch forward to a commit built on it (ADR-106): only a
// fast forward, only if nobody moved it meanwhile. With the branch checked out
// in `repoRoot` the working tree follows (`merge --ff-only`); otherwise the
// ref is updated with a compare-and-swap.

import { execFileSync, spawnSync } from "node:child_process";

// Local git on an existing clone.
const LOCAL_GIT_TIMEOUT_MS = 30_000;

/** Moves `branch` from `expected` to `commit`; false, with nothing changed, when it no longer points at `expected`. */
export function fastForwardBranch(repoRoot: string, branch: string, expected: string, commit: string): boolean {
  const git = (args: readonly string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: LOCAL_GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (git(["rev-parse", "--verify", `refs/heads/${branch}`]) !== expected) return false;
  const current = spawnSync("git", ["branch", "--show-current"], { cwd: repoRoot, encoding: "utf8", timeout: LOCAL_GIT_TIMEOUT_MS }).stdout.trim();
  if (current === branch) git(["merge", "-q", "--ff-only", commit]);
  else git(["update-ref", `refs/heads/${branch}`, commit, expected]);
  return true;
}
