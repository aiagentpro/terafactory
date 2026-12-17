// Policy changes made from the floor are commits (FR-CERT-01) that
// reach the project's default branch through a reviewed policy branch
//: the certifier reads policy from there, and the commit is the
// audit record of who changed it, in Tera-Operator and Tera-Roles trailers.
// Git history is already chained and reviewed like code.

import type { Role } from "../floor/roles.ts";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { CONFIG_FILE, configPathFor, settingsManaged } from "../config/managed-settings.ts";
import { recordSettingsChange } from "./settings-history.ts";


// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

/** The person a change is recorded for. */
export interface ConfigChangeActor {
  readonly id: string;
  readonly roles: readonly Role[];
}

export class ConfigCommitError extends Error {
  readonly failure_mode = "config.commit_failed";
}

/** Whether the project applies policy changes straight to its default branch (factory.policy_changes). */
export function policyChangesDirect(consumerRoot: string): boolean {
  return parseDocument(readFileSync(configPathFor(consumerRoot), "utf8")).getIn(["factory", "policy_changes"]) === "direct";
}

/** project.default_base from agentic.config.yaml, main when unset. */
export function defaultBase(consumerRoot: string): string {
  const cfg = parseDocument(readFileSync(configPathFor(consumerRoot), "utf8")).getIn(["project", "default_base"]);
  return typeof cfg === "string" ? cfg : "main";
}

const POLICY_BRANCH_PREFIX = "tera/policy-";

/** The branch a new policy change is committed on: tera/policy-YYYYMMDD-HHMMSS, in UTC. */
export function policyBranchName(now: Date): string {
  return `${POLICY_BRANCH_PREFIX}${now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-")}`;
}

/** The branch checked out in the checkout, or "" when none is (a detached HEAD). */
export function currentBranch(consumerRoot: string): string {
  return spawnSync("git", ["branch", "--show-current"], { cwd: consumerRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS }).stdout?.trim() ?? "";
}

export function isPolicyBranch(branch: string): boolean {
  return branch.startsWith(POLICY_BRANCH_PREFIX);
}

/** Whether a policy change can be saved here: settings the platform keeps always can; otherwise on the default branch (a policy branch is cut from it) or on an open policy branch. */
export function canSavePolicy(consumerRoot: string): boolean {
  return settingsManaged(consumerRoot) || canCommitPolicy(consumerRoot);
}

/** Whether a policy change can be committed here: on the default branch (a policy branch is cut from it) or on an open policy branch. */
export function canCommitPolicy(consumerRoot: string): boolean {
  const branch = currentBranch(consumerRoot);
  return branch !== "" && (branch === defaultBase(consumerRoot) || isPolicyBranch(branch));
}

/**
 * Where `commitPolicy` will leave a change made now, in words: on the default branch (no remote to review it on, or the project applies
 * policy directly), on the open policy branch, or on a new policy branch left for review. Read before the commit, from the same facts.
 */
export function policyLanding(consumerRoot: string): string {
  const git = (args: readonly string[]) => spawnSync("git", args, { cwd: consumerRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  const base = defaultBase(consumerRoot);
  const started = currentBranch(consumerRoot);
  const born = git(["rev-parse", "--verify", "--quiet", "HEAD"]).status === 0;
  if (started !== base) return `on ${started}, the open policy branch, for review`;
  if (!born || policyChangesDirect(consumerRoot)) return `on ${base}`;
  return git(["remote"]).stdout.trim() === "" ? `on ${base} (the project has no remote to review it on)` : "on a new policy branch for review";
}

/** The commit trailers naming who made a policy change. */
const trailersFor = (who?: ConfigChangeActor): string => (who ? `\n\nTera-Operator: ${who.id}\nTera-Roles: ${who.roles.join(", ") || "none"}` : "");

/**
 * Commits `paths` (only those) on the branch checked out, with no policy
 * branch: setup's "commit straight to the default branch". False
 * when nothing changed; throws ConfigCommitError when git refuses.
 */
export function commitOnBranch(consumerRoot: string, paths: readonly string[], message: string, who?: ConfigChangeActor): boolean {
  const git = (args: readonly string[]) => spawnSync("git", args, { cwd: consumerRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (paths.length === 0) return false;
  if (git(["add", "--", ...paths]).status !== 0) throw new ConfigCommitError(`git add failed in ${consumerRoot}`);
  if (git(["diff", "--cached", "--quiet", "--", ...paths]).status === 0) return false;
  const commit = git(["commit", "-q", "-m", `${message}${trailersFor(who)}`, "--", ...paths]);
  if (commit.status !== 0) throw new ConfigCommitError(`git commit failed: ${commit.stderr.trim()}`);
  return true;
}

/**
 * Commits `paths` (only those) as a policy change, never on the default
 * branch itself: on the open policy branch when that is checked
 * out, else on a new tera/policy-<time> branch cut from the default branch,
 * which stays checked out so the floor runs with the change while its pull
 * request is reviewed. Without a remote there is no one to review it, so the
 * branch is merged into the default branch at once and deleted. When `who`
 * is given, trailers name them. False when the checkout is on another branch
 * or nothing changed; throws ConfigCommitError when git refuses, leaving the
 * checkout on the branch it was on.
 */
export function commitPolicy(consumerRoot: string, allPaths: readonly string[], message: string, who?: ConfigChangeActor, now: () => Date = () => new Date()): boolean {
  const git = (args: readonly string[]) => spawnSync("git", args, { cwd: consumerRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  // On the platform the settings file is a new version it keeps (ADR-085), and nothing is committed to the repository: the
  // workflow and notes are versions it keeps too, recorded where they are written (ADR-090).
  if (settingsManaged(consumerRoot)) {
    if (allPaths.includes(CONFIG_FILE)) recordSettingsChange(consumerRoot, message.replace(/ \(terafactory floor[^)]*\)$/, ""), who);
    return false;
  }
  const paths = allPaths;
  if (!canCommitPolicy(consumerRoot) || paths.length === 0) return false;
  if (git(["add", "--", ...paths]).status !== 0) throw new ConfigCommitError(`git add failed in ${consumerRoot}`);
  if (git(["diff", "--cached", "--quiet", "--", ...paths]).status === 0) return false;
  const base = defaultBase(consumerRoot);
  const started = currentBranch(consumerRoot);
  // A repository with no commit yet has nothing to branch from or review against: its first commit is the default branch.
  const born = git(["rev-parse", "--verify", "--quiet", "HEAD"]).status === 0;
  // A project that applies policy straight to its default branch commits there; publishing pushes it.
  const branch = started === base && born && !policyChangesDirect(consumerRoot) ? policyBranchName(now()) : started;
  if (branch !== started && git(["checkout", "-q", "-b", branch]).status !== 0) throw new ConfigCommitError(`could not make the policy branch ${branch}`);
  const back = (): void => {
    if (branch === started) return;
    git(["checkout", "-q", started]);
    git(["branch", "-q", "-D", branch]);
  };
  const commit = git(["commit", "-q", "-m", `${message}${trailersFor(who)}`, "--", ...paths]);
  if (commit.status !== 0) {
    back();
    throw new ConfigCommitError(`git commit failed: ${commit.stderr.trim()}`);
  }
  if (branch === base || git(["remote"]).stdout.trim() !== "") return true;
  if (git(["checkout", "-q", base]).status !== 0) throw new ConfigCommitError(`committed on ${branch}, but ${base} could not be checked out to merge it`);
  const merged = git(["merge", "-q", "--no-edit", branch]);
  if (merged.status !== 0) {
    git(["merge", "--abort"]);
    git(["checkout", "-q", branch]);
    throw new ConfigCommitError(`committed on ${branch}, but it could not be merged into ${base}: ${merged.stdout.trim() || merged.stderr.trim()}`);
  }
  git(["branch", "-q", "-D", branch]);
  return true;
}
