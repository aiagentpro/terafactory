// Runners (FR-RUNNER-01..02, ADR-057, design.md §11.7, CONTRACT.md in this
// directory). A runner owns where a unit's session executes: it prepares the
// workspace on the unit's own branch, collects the branch's diff, and destroys the workspace on every
// path. The loop, tracker and git steps stay where the loop runs. A kind this
// machine cannot provide is never downgraded to a weaker one: selecting it
// HALTs the unit with runner_policy_unsupported (contract rule 4).

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { RunnerConfig } from "../../config/config-loader.ts";
import { resolveWorkspacePath, sanitizeWorkspaceKey } from "../../loop/workspace.ts";
import { runtimeDir } from "../runtime-state.ts";
import { runShell, type ShellRun } from "../../evidence/command-gate.ts";
import type { HarnessClient } from "../../harness/harness-client.ts";

export type RunnerKind = "local" | "docker" | "github-actions" | "kubernetes" | "fargate";

// Local git on an existing clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;

/** A prepared workspace: always the kind with the id, never an id whose meaning the caller must guess. */
export interface WorkspaceRef {
  readonly kind: RunnerKind;
  /** The worktree path for `local`; a container, job or task id otherwise. */
  readonly id: string;
  /** Where the loop reads and commits the unit's files: the worktree on this machine. */
  readonly path: string;
  readonly branch: string;
  readonly base: string;
  /** A unit continued by recovery found its branch and kept its commits. */
  readonly resumed: boolean;
  /** The pinned image sessions run in, for runners that use one (provenance runner.image_digest). */
  readonly image?: string;
  /** For a second session of a unit in another checkout (its inspector's): the unit's own workspace id, whose network, proxy and relay it shares. */
  readonly unit?: string;
}

/** A folder of the unit's own session home: where this host writes it, and where the unit's sessions see it. */
export interface FeedbackHome {
  readonly host: string;
  readonly seen: string;
}

export interface Runner {
  readonly kind: RunnerKind;
  /** The unit's workspace on `branch`: a fresh branch at `base`, or, for a unit a recovery continues, its existing branch. */
  prepare(unitId: string, base: string, branch: string, continuing: boolean): WorkspaceRef;
  /**
   * The agent's command for a session in `ws`, wrapped so it runs where this runner runs sessions; `envNames` are passed
   * through from the session's environment (its credential). `secrets` are their values, for a runner that keeps
   * a key out of the sandbox and relays it instead. `plain` are values that are not secret, set as given: the
   * addresses of the builder's own services.
   */
  launch(ws: WorkspaceRef, command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>, plain?: Readonly<Record<string, string>>): string;
  /**
   * The command for a second session of the unit in `ws` working in the checkout at `path` (its inspector's), wrapped so it runs
   * in the unit's sandbox, on its network and proxy, with a home of its own (ADR-092); absent for a runner whose
   * sessions run on this host.
   */
  launchAt?(ws: WorkspaceRef, path: string, role: string, command: string, envNames?: readonly string[], secrets?: Readonly<Record<string, string>>): string;
  /**
   * Where a retry's feedback files are kept for the builder's next session in `ws`: in its own home, never its
   * inspector's, and removed with the workspace. Absent for a runner whose sessions cannot read a folder this host writes.
   */
  feedbackHome?(ws: WorkspaceRef): FeedbackHome;
  /** The home of the unit's session in `ws` (its builder's, or with `role` its second session's), on this host and as the sandbox sees it; absent where sessions run on this host. */
  agentHome?(ws: WorkspaceRef, role?: string): FeedbackHome;
  /** The Docker network the unit's sessions and gates run on, which its services join; absent for a runner on this host. */
  serviceNetwork?(ws: WorkspaceRef): string;
  /** The runtime the unit's containers run under, which its services run under too. */
  readonly containerRuntime?: string;
  /** Runs a gate's command on the unit's commit where this runner runs sessions, never on a weaker host. */
  exec(ws: WorkspaceRef, command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv, names?: readonly string[]): Promise<ShellRun>;
  /**
   * Hands every file the session in `ws` (or the unit's second session in the checkout at `path`) made or changed back to
   * the loop's user: called as each session ends, before the loop reads, commits or removes its files. Absent for
   * a runner whose sessions run as the loop's user.
   */
  reclaim?(ws: WorkspaceRef, path?: string): void;
  /** The system packages the unit's last session installed in its sandbox; absent where a session cannot install any. */
  installedPackages?(ws: WorkspaceRef): readonly string[];
  /** A runner whose sessions run away from the loop supplies the agent client for its units; absent, the configured client runs here. */
  client?(ws: WorkspaceRef, agent: string): HarnessClient;
  /** The branch's diff against its base and where the branch stands. */
  collect(ws: WorkspaceRef): { readonly diff: string; readonly branchState: { readonly head: string; readonly ahead: number } };
  /** Removes the workspace; the branch and its commits stay. Idempotent. */
  destroy(ws: WorkspaceRef): void;
}

/**
 * A sandbox for one read-only session on a worktree the caller made (a
 * ticket's criteria drafted while it waits): the runner's
 * isolation, its own internal network and egress proxy, and no branch.
 */
export interface SessionSandbox {
  /** Places `worktree` (checked out at `base`) in a sandbox of its own. */
  attach(worktree: string, base: string): WorkspaceRef;
  launch: Runner["launch"];
  /** Removes the sandbox; the worktree is the caller's to remove. Idempotent. */
  detach(ws: WorkspaceRef): void;
}

export class RunnerUnsupportedError extends Error {
  readonly failure_mode = "runner_policy_unsupported";
  constructor(readonly kind: string, detail: string) {
    super(`runner ${kind}: ${detail}`);
    this.name = "RunnerUnsupportedError";
  }
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const branchExists = (repoRoot: string, branch: string): boolean => {
  try {
    git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    // rev-parse --verify exits 1 for a missing ref: that is the answer, not an error.
    return false;
  }
};

/** Where a unit's worktree is made on this machine, for every runner that prepares one here. */
export function unitWorktreePath(repoRoot: string, unitId: string): string {
  return resolveWorkspacePath(join(runtimeDir(repoRoot), "worktrees"), sanitizeWorkspaceKey(unitId));
}

/**
 * The default runner: a git worktree per unit under
 * `.terafactory/runtime/worktrees/`, the agent in its own process group
 * (the harness clients start it detached and end the group), writes outside
 * the worktree refused by the allowlist. Zero setup.
 */
export function localRunner(repoRoot: string): Runner {
  // The session runs on this host, so it reads the unit's feedback where the loop writes it, out of the worktree so it is never committed.
  const feedbackDir = (ws: WorkspaceRef): string => join(runtimeDir(repoRoot), "feedback", basename(ws.path));
  return {
    kind: "local",
    prepare(unitId, base, branch, continuing) {
      const path = unitWorktreePath(repoRoot, unitId);
      // A worktree left by an interrupted pass is dropped; its branch holds everything the loop committed.
      if (existsSync(path)) execFileSync("git", ["worktree", "remove", "--force", path], { cwd: repoRoot, stdio: "pipe", timeout: GIT_TIMEOUT_MS });
      git(repoRoot, ["worktree", "prune"]);
      mkdirSync(dirname(path), { recursive: true });
      const resumed = continuing && branchExists(repoRoot, branch);
      // A fresh unit starts at the base even if an earlier run left a branch of that name.
      if (resumed) git(repoRoot, ["worktree", "add", path, branch]);
      else git(repoRoot, ["worktree", "add", "-B", branch, path, base]);
      return { kind: "local", id: path, path, branch, base, resumed };
    },
    launch: (_ws, command) => command,
    feedbackHome: (ws) => ({ host: feedbackDir(ws), seen: feedbackDir(ws) }),
    exec: (_ws, command, cwd, timeoutMs, env) => runShell(command, cwd, timeoutMs, env),
    collect(ws) {
      const head = git(ws.path, ["rev-parse", "HEAD"]);
      const mergeBase = git(ws.path, ["merge-base", "HEAD", ws.base]);
      return { diff: git(ws.path, ["diff", `${mergeBase}..HEAD`]), branchState: { head, ahead: Number(git(ws.path, ["rev-list", "--count", `${mergeBase}..HEAD`])) } };
    },
    destroy(ws) {
      if (existsSync(ws.path)) execFileSync("git", ["worktree", "remove", "--force", ws.path], { cwd: repoRoot, stdio: "pipe", timeout: GIT_TIMEOUT_MS });
      git(repoRoot, ["worktree", "prune"]);
      rmSync(feedbackDir(ws), { recursive: true, force: true });
    },
  };
}

/**
 * On a Team Server or a platform worker, sessions a project would run on the
 * host itself run in the host's sandbox instead: the docker runner
 * with the sandbox's settings (image, egress, limits) under the project's own
 * docker settings. A project that chose the docker runner keeps its image and
 * egress, but runs under the sandbox's runtime, limits and private-address
 * refusal. Anywhere else, and for runners that run off this host,
 * the policy stands.
 */
export function serverSandbox(kind: RunnerKind, runner: RunnerConfig, env: NodeJS.ProcessEnv): { readonly kind: RunnerKind; readonly runner: RunnerConfig } {
  const raw = env["TERA_SERVER_SANDBOX"];
  if ((kind !== "local" && kind !== "docker") || !raw) return { kind, runner };
  const sandbox = JSON.parse(raw) as Partial<RunnerConfig["docker"]>;
  const imposed = Object.fromEntries((["runtime", "deny_private_networks", "cpus", "memory", "pids_limit", "disk", "cpu_shares", "oom_score_adj", "engine_image"] as const).filter((k) => sandbox[k] !== undefined).map((k) => [k, sandbox[k]]));
  if (kind === "docker") return { kind, runner: { ...runner, docker: { ...runner.docker, ...imposed } } };
  return { kind: "docker", runner: { ...runner, docker: { ...runner.docker, ...sandbox, env: [...new Set([...(sandbox.env ?? []), ...runner.docker.env])], egress: [...new Set([...(sandbox.egress ?? []), ...runner.docker.egress])] } } };
}

/** The runner kind for a ticket: `runner.by_ticket_class[class]`, else `factory.runner`. */
export function runnerKindFor(factoryRunner: RunnerKind, runner: RunnerConfig, ticketClass: string): RunnerKind {
  return (runner.by_ticket_class[ticketClass] as RunnerKind | undefined) ?? factoryRunner;
}

/** Makes a runner for a repository under the runner policy; throws RunnerUnsupportedError when it cannot honour that policy here. */
export type RunnerFactory = (repoRoot: string, policy: RunnerConfig, env: NodeJS.ProcessEnv, limits: RunnerLimits) => Runner;

/** The session limits a runner enforces where the session runs (factory.timeout_minutes). */
export interface RunnerLimits {
  readonly turnTimeoutMs: number;
}

/** The runner this machine provides for `kind`; throws RunnerUnsupportedError for one it cannot, never a weaker substitute. */
export function runnerFor(kind: RunnerKind, repoRoot: string, policy: RunnerConfig, available: Readonly<Partial<Record<RunnerKind, RunnerFactory>>>, env: NodeJS.ProcessEnv, limits: RunnerLimits): Runner {
  const make = available[kind];
  if (!make) throw new RunnerUnsupportedError(kind, `no ${kind} runner is available to this loop; units that policy sends to it halt rather than run with weaker isolation`);
  return make(repoRoot, policy, env, limits);
}
