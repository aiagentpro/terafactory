// The loop, not the agent, commits an attempt's work (PRD §3 step 3, §8.7
// "prompting the agent to commit" is refused; ADR-062). After a completed
// turn, whatever the agent left in its worktree is committed here — a
// deterministic step, so no WORKFLOW.md has to ask for it. An agent that
// committed on its own leaves a clean tree and nothing happens.

import { spawnSync } from "node:child_process";

// A local add/commit; 30s covers a cold, large worktree.
const GIT_TIMEOUT_MS = 30_000;
// Used only when the repository configures no identity (a bare CI runner); a configured identity always wins.
const FALLBACK_IDENTITY = { name: "terafactory", email: "terafactory@localhost" } as const;

export type AttemptCommit =
  | { readonly kind: "committed"; readonly sha: string }
  | { readonly kind: "clean" }
  | { readonly kind: "failed"; readonly detail: string };

function git(worktree: string, args: readonly string[]) {
  return spawnSync("git", args, { cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
}

function failure(step: string, run: ReturnType<typeof git>): AttemptCommit {
  return { kind: "failed", detail: `git ${step} failed: ${(run.stderr || run.error?.message || String(run.status)).trim()}` };
}

function identityArgs(worktree: string): string[] {
  const configured = (key: string) => git(worktree, ["config", "--get", key]).stdout.trim() !== "";
  return [
    ...(configured("user.name") ? [] : ["-c", `user.name=${FALLBACK_IDENTITY.name}`]),
    ...(configured("user.email") ? [] : ["-c", `user.email=${FALLBACK_IDENTITY.email}`]),
  ];
}

// The agent's author address: a reserved domain, so it can never be mistaken for a real mailbox.
const AGENT_EMAIL_DOMAIN = "agents.terafactory.invalid";

/** `git --author` for work the agent wrote: "<agent> (terafactory)" at a reserved address. */
export function agentAuthor(agent: string): string {
  const id = agent.replace(/[^A-Za-z0-9._-]/g, "-");
  return `${id} (terafactory) <${id}@${AGENT_EMAIL_DOMAIN}>`;
}

/**
 * Commits every change in `worktree` (tracked, untracked, deleted) with
 * `message`, authored by `author` when given (the committer stays the
 * repository's identity). Returns `clean` when there is nothing to commit,
 * `committed` with the new HEAD, or `failed` with git's own reason — never throws.
 */
export function commitAttempt(worktree: string, message: string, author?: string): AttemptCommit {
  const status = git(worktree, ["status", "--porcelain"]);
  if (status.status !== 0 || status.error) return failure("status", status);
  if (status.stdout.trim() === "") return { kind: "clean" };

  const add = git(worktree, ["add", "-A"]);
  if (add.status !== 0 || add.error) return failure("add", add);
  const commit = git(worktree, [...identityArgs(worktree), "commit", "-q", "--no-verify", ...(author ? ["--author", author] : []), "-m", message]);
  if (commit.status !== 0 || commit.error) return failure("commit", commit);
  const head = git(worktree, ["rev-parse", "HEAD"]);
  if (head.status !== 0 || head.error) return failure("rev-parse", head);
  return { kind: "committed", sha: head.stdout.trim() };
}

export type FoldedAttempts =
  | { readonly kind: "folded"; readonly sha: string; readonly kept: readonly string[] }
  | { readonly kind: "unchanged" }
  | { readonly kind: "failed"; readonly detail: string };

// Where an attempt the loop folded away is kept: a local ref, never pushed (a push names the unit's branch alone).
const ATTEMPTS_REF = "refs/terafactory/attempts";

/**
 * Folds the unit's commits since what it last published (`origin/<branch>`
 * when that is in its history, else where it left `base`) into one commit
 * with the same tree, message and author as HEAD, and moves the branch to it
 *: what is published for a revision is only the tree it was
 * verified as, never an earlier attempt's commit, a secret a gate caught
 * included. Each commit folded away stays on the machine under
 * refs/terafactory/attempts/<unit>/, for the provenance record. A history
 * with a merge in it is left as it is. Never throws.
 */
export function foldAttempts(worktree: string, unitId: string, branch: string, base: string): FoldedAttempts {
  const out = (args: readonly string[]): string | null => {
    const r = git(worktree, args);
    return r.status === 0 && !r.error ? r.stdout.trim() : null;
  };
  const head = out(["rev-parse", "HEAD"]);
  if (head === null) return { kind: "failed", detail: "git rev-parse HEAD failed" };
  const published = out(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
  const onto = published && git(worktree, ["merge-base", "--is-ancestor", published, head]).status === 0 ? published : out(["merge-base", head, base]);
  if (onto === null) return { kind: "failed", detail: `git merge-base ${head.slice(0, 7)} ${base} failed` };
  const range = out(["rev-list", "--parents", `${onto}..${head}`]);
  if (range === null) return { kind: "failed", detail: `git rev-list ${onto.slice(0, 7)}..HEAD failed` };
  const commits = range === "" ? [] : range.split("\n").map((l) => l.split(" "));
  if (commits.length <= 1 || commits.some((c) => c.length > 2)) return { kind: "unchanged" };
  const author = out(["log", "-1", "--format=%an%x00%ae%x00%aI%x00%B", head]);
  if (author === null) return { kind: "failed", detail: "git log HEAD failed" };
  const [name, email, date, ...body] = author.split("\0");
  const folded = spawnSync("git", [...identityArgs(worktree), "commit-tree", `${head}^{tree}`, "-p", onto, "-F", "-"], {
    cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS, input: body.join("\0"),
    env: { ...process.env, GIT_AUTHOR_NAME: name ?? "", GIT_AUTHOR_EMAIL: email ?? "", GIT_AUTHOR_DATE: date ?? "" },
  });
  if (folded.status !== 0 || folded.error) return failure("commit-tree", folded) as FoldedAttempts;
  const sha = folded.stdout.trim();
  const kept = commits.map((c) => c[0]!);
  for (const c of kept) {
    const keep = git(worktree, ["update-ref", `${ATTEMPTS_REF}/${unitId}/${c}`, c]);
    if (keep.status !== 0 || keep.error) return failure("update-ref", keep) as FoldedAttempts;
  }
  // The tree is HEAD's, so the index and the worktree stay as they are.
  const moved = git(worktree, ["reset", "-q", "--soft", sha]);
  if (moved.status !== 0 || moved.error) return failure("reset", moved) as FoldedAttempts;
  return { kind: "folded", sha, kept };
}
