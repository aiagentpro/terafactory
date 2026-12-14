// The one kind of pull request a hosted project's floor opens other than a
// ticket's (ADR-090 D6): a change to the repository's own files that a
// person chose to propose from a finding, such as the CI step that uploads a
// test report. It is cut from the remote's default branch in a throwaway
// worktree, so the platform's checkout is never moved or touched, pushed and
// opened through the git adapter, and names who asked for it.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AdapterError, callAdapter } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import { defaultBase, type ConfigChangeActor } from "./config-commit.ts";
import { gitHostOf } from "./policy-publish.ts";

// Local git on the checkout; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// One adapter round trip: a push or a pull request.
const ADAPTER_TIMEOUT_MS = 60_000;

export type RepositoryChange =
  | { readonly kind: "pull_request"; readonly branch: string; readonly number: number; readonly url: string }
  | { readonly kind: "not_opened"; readonly detail: string };

/** The branch a proposed change goes on: tera/<topic>-YYYYMMDD-HHMMSS, in UTC. */
export const changeBranchName = (topic: string, now: Date): string => `tera/${topic}-${now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")}`;

/**
 * Opens one pull request into the default branch with `files` (path to its
 * whole new text). Never commits on, checks out or moves the checkout's own
 * branch; the throwaway worktree is removed whatever happens.
 */
export async function proposeRepositoryChange(root: string, topic: string, files: Readonly<Record<string, string>>, title: string, body: string, who: ConfigChangeActor, deps: { readonly env?: NodeJS.ProcessEnv; readonly now?: () => Date; /** Where the adapters are; the installed package's when absent. */ readonly terafactoryRoot?: string } = {}): Promise<RepositoryChange> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const host = gitHostOf(root);
  if (host === "none") return { kind: "not_opened", detail: "no git host is connected to open a pull request" };
  const git = (cwd: string, args: readonly string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  const base = defaultBase(root);
  const branch = changeBranchName(topic, now());
  if (git(root, ["fetch", "-q", "origin", base]).status !== 0) return { kind: "not_opened", detail: `origin/${base} could not be fetched` };
  const parent = mkdtempSync(join(tmpdir(), "tera-change-"));
  const tree = join(parent, "w");
  try {
    if (git(root, ["worktree", "add", "-q", "-b", branch, tree, `origin/${base}`]).status !== 0) return { kind: "not_opened", detail: `could not cut ${branch} from origin/${base}` };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(tree, path)), { recursive: true });
      writeFileSync(join(tree, path), text);
    }
    git(tree, ["add", "--", ...Object.keys(files)]);
    const commit = git(tree, ["commit", "-q", "-m", `${title}\n\nTera-Operator: ${who.id}\nTera-Roles: ${who.roles.join(", ") || "none"}`]);
    if (commit.status !== 0) return { kind: "not_opened", detail: `nothing to propose: ${(commit.stdout || commit.stderr).trim().split("\n")[0] ?? "the files are as they are"}` };
    const call = (fn: string, args: readonly string[]) => callAdapter({ category: "git", impl: host, fn, args: [...args], repoRoot: tree, env, timeoutMs: ADAPTER_TIMEOUT_MS, ...(deps.terafactoryRoot ? { terafactoryRoot: deps.terafactoryRoot } : {}) });
    const pushed = (await call("tera_git_branch_push", [branch])).parsed as { ok?: boolean; detail?: string } | undefined;
    if (pushed?.ok !== true) return { kind: "not_opened", detail: `push ${branch}: ${redactText(String(pushed?.detail ?? "the push was refused")).slice(0, 300)}` };
    const pr = (await call("tera_git_pr_create", [base, branch, title, body])).parsed as { ok?: boolean; pr_number?: number; url?: string; detail?: string } | undefined;
    if (pr?.ok !== true || typeof pr.pr_number !== "number") return { kind: "not_opened", detail: `open a pull request from ${branch}: ${redactText(String(pr?.detail ?? "the host refused it")).slice(0, 300)}` };
    return { kind: "pull_request", branch, number: pr.pr_number, url: pr.url ?? "" };
  } catch (err) {
    if (err instanceof AdapterError) return { kind: "not_opened", detail: redactText(err.message).slice(0, 300) };
    throw err;
  } finally {
    git(root, ["worktree", "remove", "--force", tree]);
    git(root, ["branch", "-q", "-D", branch]);
    rmSync(parent, { recursive: true, force: true });
  }
}
