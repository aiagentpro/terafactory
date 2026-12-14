// The GitHub Actions runner (FR-RUNNER-01..02, ADR-057, design.md
// §11.7). A unit's agent sessions and gates run as runs of the
// terafactory-session workflow (factory/runner/github-actions/) in the
// consumer's repository: each run checks out the unit's own branch, runs
// `terafactory session` (or the gate's command) with the pinned CLI, and
// uploads the result. The run's token only reads the repository; the loop
// applies the returned patch to the unit's worktree here and pushes the
// unit's branch itself, through the git adapter, with a lease — so nothing
// but the loop ever writes, and only to `tera/<unit>`. What this machine
// cannot honour (gh not signed in, the workflow not installed, an unpinned
// CLI) is RunnerUnsupportedError: the unit HALTs runner_policy_unsupported.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import type { RunnerConfig } from "../../config/config-loader.ts";
import { callAdapter } from "../../adapters/loader.ts";
import type { ShellRun } from "../../evidence/command-gate.ts";
import { AttemptStoppedError, UnknownSessionError, type HarnessClient } from "../../harness/harness-client.ts";
import type { HarnessClientResult } from "../../types/generated/harness-result.ts";
import { sessionFailure, sessionResultFrom, tarOf, workspaceFiles } from "./remote-session.ts";
import { newUlid } from "../ulid.ts";
import { localRunner, RunnerUnsupportedError, type Runner, type WorkspaceRef } from "./runner.ts";

// gh calls that read or start something; a minute covers a slow API.
const GH_TIMEOUT_MS = 60_000;
// How often a dispatched run is checked; runs take minutes, so a few seconds of lag is nothing.
const DEFAULT_POLL_MS = 5_000;
// How long a dispatched run may take to show its name in the run list (it does once a runner picks it up) before the dispatch counts as lost.
const DEFAULT_FIND_RUN_MS = 600_000;
// workflow_dispatch accepts at most 65,535 characters of inputs; the rest of the inputs are short.
const MAX_PAYLOAD_CHARS = 60_000;
// An exact npm version (name@1.2.3, prereleases allowed) or a tarball in the checkout: never a range.
const PINNED_CLI = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$|^file:[^\s]+$/;

export interface GithubActionsOptions {
  readonly gh?: string;
  readonly pollMs?: number;
  readonly findRunMs?: number;
  /** A session's time limit (factory.timeout_minutes); a run still going then is cancelled. */
  readonly turnTimeoutMs?: number;
  readonly terafactoryRoot?: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function githubActionsRunner(repoRoot: string, policy: RunnerConfig, env: NodeJS.ProcessEnv = process.env, o: GithubActionsOptions = {}): Runner {
  const g = policy.github_actions;
  if (!g.cli || !PINNED_CLI.test(g.cli)) throw new RunnerUnsupportedError("github-actions", `runner.github_actions.cli must pin the CLI the job runs (an exact npm version or file:<path>), not ${g.cli ?? "unset"}`);
  const gh = (args: readonly string[]): { ok: boolean; out: string } => {
    const r = spawnSync(o.gh ?? "gh", args, { cwd: repoRoot, env, encoding: "utf8", timeout: GH_TIMEOUT_MS });
    return { ok: r.status === 0 && !r.error, out: r.status === 0 ? r.stdout : `${r.stderr ?? ""}${r.error?.message ?? ""}`.trim() };
  };
  if (!gh(["auth", "status"]).ok) throw new RunnerUnsupportedError("github-actions", "gh is not signed in on this machine");
  const view = gh(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"]);
  if (!view.ok) throw new RunnerUnsupportedError("github-actions", `this repository has no GitHub remote gh can read (${view.out.split("\n")[0]})`);
  const repo = JSON.parse(view.out) as { nameWithOwner: string; defaultBranchRef: { name: string } };
  if (!gh(["api", `repos/${repo.nameWithOwner}/actions/workflows/${g.workflow}`]).ok) {
    throw new RunnerUnsupportedError("github-actions", `${g.workflow} is not on ${repo.nameWithOwner}'s ${repo.defaultBranchRef.name}: copy factory/runner/github-actions/terafactory-session.yml to .github/workflows/${g.workflow}`);
  }
  const local = localRunner(repoRoot);
  const pollMs = o.pollMs ?? DEFAULT_POLL_MS;
  const active = new Map<string, string>();

  /** Publishes the unit's branch as it is here, overwriting the remote only if it is what was last seen there. */
  const push = async (ws: WorkspaceRef): Promise<void> => {
    const remote = spawnSync("git", ["ls-remote", "origin", `refs/heads/${ws.branch}`], { cwd: ws.path, env, encoding: "utf8", timeout: GH_TIMEOUT_MS }).stdout.trim().split(/\s/)[0];
    const r = await callAdapter({
      category: "git", impl: "github", fn: "tera_git_branch_push", args: [ws.branch, ...(remote ? [`--force-with-lease=${remote}`] : [])], repoRoot: ws.path, env, timeoutMs: GH_TIMEOUT_MS,
      ...(o.terafactoryRoot ? { terafactoryRoot: o.terafactoryRoot } : {}),
    });
    if ((r.parsed as { ok?: boolean } | undefined)?.ok !== true) throw sessionFailure(`pushing ${ws.branch} for the run failed: ${(r.parsed as { reason?: string } | undefined)?.reason ?? r.stderr.trim()}`);
  };

  /** One run of the workflow on the unit's branch; its artifact directory, or timedOut. */
  const dispatch = async (ws: WorkspaceRef, inputs: Readonly<Record<string, string>>, limitMs: number, signal?: AbortSignal): Promise<{ readonly dir: string; readonly runId: string } | { readonly timedOut: true }> => {
    await push(ws);
    const request = newUlid();
    const fields = { request, unit: basenameOf(ws), branch: ws.branch, ...inputs };
    const started = gh(["workflow", "run", g.workflow, "--ref", repo.defaultBranchRef.name, ...Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`])]);
    if (!started.ok) throw sessionFailure(`dispatching ${g.workflow} failed: ${started.out.split("\n")[0]}`);
    let runId: string | undefined;
    for (const until = Date.now() + (o.findRunMs ?? DEFAULT_FIND_RUN_MS); !runId && Date.now() < until;) {
      const list = gh(["run", "list", "--workflow", g.workflow, "--event", "workflow_dispatch", "--limit", "30", "--json", "databaseId,displayTitle"]);
      runId = list.ok ? String((JSON.parse(list.out) as { databaseId: number; displayTitle: string }[]).find((x) => x.displayTitle === `terafactory ${request}`)?.databaseId ?? "") || undefined : undefined;
      if (!runId) await sleep(pollMs);
    }
    if (!runId) throw sessionFailure(`the ${g.workflow} run for request ${request} never appeared`);
    active.set(ws.id, runId);
    try {
      for (const until = Date.now() + limitMs; ;) {
        if (signal?.aborted) {
          gh(["run", "cancel", runId]);
          throw new AttemptStoppedError();
        }
        const state = gh(["run", "view", runId, "--json", "status,conclusion"]);
        const s = state.ok ? (JSON.parse(state.out) as { status: string; conclusion: string }) : null;
        if (s?.status === "completed") {
          if (s.conclusion !== "success") throw sessionFailure(`${g.workflow} run ${runId} ended ${s.conclusion}`);
          break;
        }
        if (Date.now() >= until) {
          gh(["run", "cancel", runId]);
          return { timedOut: true };
        }
        await sleep(pollMs);
      }
    } finally {
      active.delete(ws.id);
    }
    const dir = mkdtempSync(join(tmpdir(), "tera-gha-"));
    const got = gh(["run", "download", runId, "-n", `tera-session-${request}`, "-D", dir]);
    if (!got.ok) throw sessionFailure(`downloading run ${runId}'s result failed: ${got.out.split("\n")[0]}`);
    return { dir, runId };
  };

  const encode = (bytes: Buffer, what: string): string => {
    const text = gzipSync(bytes).toString("base64");
    if (text.length > MAX_PAYLOAD_CHARS) throw Object.assign(new Error(`${what} is ${text.length} characters compressed; a workflow run takes at most ${MAX_PAYLOAD_CHARS}`), { failure_mode: "runner_policy_unsupported" });
    return text;
  };

  return {
    kind: "github-actions",
    prepare(unitId, base, branch, continuing) {
      return { ...local.prepare(unitId, base, branch, continuing), kind: "github-actions" };
    },
    launch: (_ws, command) => command,
    client(ws, agent): HarnessClient {
      const sessions = new Map<string, { readonly unitId: string; readonly worktree: string; readonly digest: string }>();
      const session = async (unitId: string, worktree: string, promptPath: string, digest: string, signal?: AbortSignal): Promise<HarnessClientResult> => {
        const started = Date.now();
        const run = await dispatch(ws, { mode: "session", agent, cli: g.cli!, policy_digest: digest, prompt: encode(readFileSync(promptPath), "the prompt") }, o.turnTimeoutMs ?? Number.MAX_SAFE_INTEGER, signal);
        if ("timedOut" in run) return { exit_code: null, terminal_state: "timed_out", session_id: `gha-${unitId}`, cost: { tokens_in: 0, tokens_out: 0, usd: 0 }, duration_ms: Date.now() - started, files_written: [] };
        try {
          const result = sessionResultFrom(run.dir, worktree, promptPath, `run ${run.runId}`);
          sessions.set(result.session_id, { unitId, worktree, digest });
          return { ...result, duration_ms: Date.now() - started };
        } finally {
          rmSync(run.dir, { recursive: true, force: true });
        }
      };
      return {
        run: (unitId, worktree, promptPath, digest, signal) => session(unitId, worktree, promptPath, digest, signal),
        // Every run is a fresh job: a continued session is the unit's branch as the loop left it, with the retry prompt.
        resume: async (sessionId, promptPath, signal) => {
          const s = sessions.get(sessionId);
          if (!s) throw new UnknownSessionError(sessionId);
          return session(s.unitId, s.worktree, promptPath, s.digest, signal);
        },
        stop: async () => {
          const runId = active.get(ws.id);
          if (runId) gh(["run", "cancel", runId]);
        },
        events: async function* () {},
      };
    },
    async exec(ws, command, cwd, timeoutMs) {
      // What the gate needs beyond the branch (the holdout tests in their copy) travels with the run.
      const extra = workspaceFiles(cwd, "untracked");
      const files = extra.length > 0 ? encode(tarOf(cwd, extra), "the gate's files") : "";
      const run = await dispatch(ws, { mode: "exec", command, files }, timeoutMs);
      if ("timedOut" in run) return { exitCode: null, timedOut: true, output: "" } satisfies ShellRun;
      try {
        return { exitCode: Number(readFileSync(join(run.dir, "exit_code"), "utf8").trim()), timedOut: false, output: readFileSync(join(run.dir, "output"), "utf8") } satisfies ShellRun;
      } finally {
        rmSync(run.dir, { recursive: true, force: true });
      }
    },
    collect: (ws) => local.collect(ws),
    destroy: (ws) => local.destroy(ws),
  };
}

function basenameOf(ws: WorkspaceRef): string {
  return ws.branch.slice(ws.branch.indexOf("/") + 1);
}
