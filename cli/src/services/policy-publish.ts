// Policy changes made on the floor reach the branch the certifier trusts
// (FR-CERT-01, design.md §13.5). Setup, Connections,
// signing and Settings commit on a tera/policy-<time> branch, never on the
// default branch itself; certification reads the policy from the remote's
// default branch, so the change is published here as that branch and a pull
// request into the default branch, and until the remote holds it the floor
// says so. Once it is merged the checkout returns to the default branch and
// catches up. Without a remote the policy branch was already merged
// locally and nothing is published.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseDocument } from "yaml";

import { AdapterError, callAdapter } from "../adapters/loader.ts";
import { readFindings } from "../bootstrap/findings.ts";
import { redactText } from "../harness/redaction.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { currentBranch, defaultBase, isPolicyBranch, policyBranchName, policyChangesDirect, type ConfigChangeActor } from "./config-commit.ts";
import { CONFIG_FILE, configPathFor, settingsManaged } from "../config/managed-settings.ts";

/** The lessons file the learn step appends to (lessons-publish.ts). */
export const LESSONS_FILE = "AGENTS.memory.md";

export type PolicyPublication =
  /** No remote: the local default branch is what the certifier trusts. */
  | { readonly kind: "local" }
  | { readonly kind: "pull_request"; readonly branch: string; readonly number: number; readonly url: string; /** Asked to commit straight to the default branch, and the host refused it: why. */ readonly direct_refused?: string }
  /** Pushed straight to the default branch, as setup was asked to. */
  | { readonly kind: "pushed"; readonly branch: string }
  /** The remote does not hold it and could not be given it here; `how` says what a person does. */
  | { readonly kind: "not_published"; readonly how: string };

export interface PolicyStatus {
  /** The remote default branch holds different policy files than the checkout's policy branch or default branch. */
  readonly pending: boolean;
  /** The ref the certifier reads the policy from, e.g. origin/dev; null without a remote. */
  readonly trusted: string | null;
  readonly pull_request?: { readonly number: number; readonly url: string };
  readonly how?: string;
  /** The local default branch is behind the remote and could not be brought up to date safely: why, and what a person does. */
  readonly needs_pull?: string;
  /** The policy changes waiting in the open policy branch, oldest first, each with who made it. */
  readonly changes?: readonly { readonly subject: string; readonly by: string | null }[];
  /** Required checks the policy pull request's CI fails: it changes none of the project's code (terafactory's files, at most the CI's report upload), so the default branch fails them already (ADR-066 D8). */
  readonly failing_on_base?: readonly string[];
  /** On the platform: the setup pull request opened before ADR-090, which nothing waits on now. */
  readonly obsolete_pull_request?: { readonly number: number; readonly url: string };
  /** Setup proved the project's install and tests and proposes them as its checks, not yet applied. */
  readonly checks_proposed?: true;
}

export type BaseSync =
  | { readonly kind: "in_step" }
  | { readonly kind: "fast_forwarded" }
  /** The remote already holds everything the local-only commits did (a squash-merged policy pull request): the branch moved to it. */
  | { readonly kind: "moved_to_remote" }
  /** The checked-out policy branch was merged: the checkout is back on the default branch, caught up as `base` says, and the branch deleted. */
  | { readonly kind: "policy_merged"; readonly branch: string; readonly base: BaseSync }
  | { readonly kind: "needs_person"; readonly why: string };

// The last sync the background refresh made, per checkout, for the header.
const lastSync = new Map<string, BaseSync>();
// Per checkout and policy pull request: the required checks its CI fails, as the background refresh last read them.
const failingOnBase = new Map<string, { readonly pr: number; readonly checks: readonly string[] }>();

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// One adapter round trip (a push, a pull request); the loader's default budget.
const ADAPTER_TIMEOUT_MS = 60_000;
// How often the floor re-reads the remote to notice a merged policy pull request.
export const POLICY_REFRESH_MS = 60_000;
// The files the certifier reads from the trusted ref (policy-ref.ts, sign.ts).
const POLICY_FILES = ["agentic.config.yaml", "WORKFLOW.md"] as const;

/** A local git command; a git that could not run at all (a checkout gone, a timeout) answers as a failure with no output. */
function git(cwd: string, args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? r.error.message : "") };
}
const recordPath = (consumerRoot: string): string => join(runtimeDir(consumerRoot), "policy-publication.json");

function hasRemote(consumerRoot: string): boolean {
  return git(consumerRoot, ["remote"]).stdout.trim() !== "";
}

/** The ref certification trusts: origin/HEAD's target, else origin/<base> (policy-ref.ts). */
function trustedRef(consumerRoot: string, base: string): string {
  const head = git(consumerRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  return head.status === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : `origin/${base}`;
}

function policyPaths(consumerRoot: string): string[] {
  const path = configPathFor(consumerRoot);
  const keyring = existsSync(path) ? parseDocument(readFileSync(path, "utf8")).getIn(["signing", "keyring"]) : undefined;
  // Settings the platform keeps are not in the repository: only its own policy files are (ADR-085).
  const files = settingsManaged(consumerRoot) ? POLICY_FILES.filter((f) => f !== CONFIG_FILE) : POLICY_FILES;
  return [...files, ...(typeof keyring === "string" ? [keyring] : [".terafactory-keyring.json"])];
}

export function gitHostOf(consumerRoot: string): string {
  const path = configPathFor(consumerRoot);
  const host = existsSync(path) ? parseDocument(readFileSync(path, "utf8")).getIn(["project", "git_host"]) : undefined;
  return typeof host === "string" ? host : "none";
}

/**
 * Publishes the policy branch checked out, with the commit just made on it:
 * pushes the branch and opens a pull request into the default branch naming
 * `what` and who, or, when its pull request is already open, updates that.
 * Remembers the pull request so the floor can link it while it is pending.
 */
export async function publishPolicy(consumerRoot: string, what: string, who: ConfigChangeActor, env: NodeJS.ProcessEnv = process.env): Promise<PolicyPublication> {
  if (!hasRemote(consumerRoot)) return { kind: "local" };
  const base = defaultBase(consumerRoot);
  const branch = currentBranch(consumerRoot);
  // Committed straight on the default branch, as the project chose: pushed there, or a pull request when it is protected.
  if (branch === base && policyChangesDirect(consumerRoot)) return publishDirect(consumerRoot, what, who, env);
  if (!isPolicyBranch(branch)) return remember(consumerRoot, { kind: "not_published", how: `commit it on a tera/policy- branch cut from ${base} and open a pull request into ${base}` });
  const host = gitHostOf(consumerRoot);
  if (host === "none") return remember(consumerRoot, { kind: "not_published", how: `push ${branch} to origin and merge it into ${base}: certification reads the policy from ${trustedRef(consumerRoot, base)}, and no git host is connected to open a pull request` });
  const call = (fn: string, args: readonly string[]) => callAdapter({ category: "git", impl: host, fn, args: [...args], repoRoot: consumerRoot, env, timeoutMs: ADAPTER_TIMEOUT_MS });
  const push = `push ${branch} to origin and open a pull request into ${base}`;
  const caughtUp = catchUpWithBase(consumerRoot, base);
  if (caughtUp !== null) return remember(consumerRoot, { kind: "not_published", how: caughtUp });
  try {
    const pushed = await call("tera_git_branch_push", [branch]);
    const p0 = pushed.parsed as { ok?: boolean; detail?: string } | undefined;
    if (p0?.ok !== true) return remember(consumerRoot, { kind: "not_published", how: `${push}: ${redactText(String(p0?.detail ?? "the push was refused")).slice(0, 300)}` });
    // A second save on the same branch goes into the pull request already open for it.
    const open = lastPublication(consumerRoot);
    if (open?.kind === "pull_request" && open.branch === branch) return remember(consumerRoot, open);
    const body = `${who.id} changed the factory's policy on the terafactory floor: ${what}.\n\nCertification reads the policy from \`${base}\` on the remote, so the change takes effect for certification once this is merged.`;
    const pr = await call("tera_git_pr_create", [base, branch, `terafactory: ${what}`, body]);
    const p = pr.parsed as { ok?: boolean; pr_number?: number; url?: string; detail?: string } | undefined;
    if (p?.ok !== true || typeof p.pr_number !== "number") return remember(consumerRoot, { kind: "not_published", how: `open a pull request from ${branch} into ${base}: ${redactText(String(p?.detail ?? "the host refused it")).slice(0, 300)}` });
    return remember(consumerRoot, { kind: "pull_request", branch, number: p.pr_number, url: p.url ?? "" });
  } catch (err) {
    if (err instanceof AdapterError) return remember(consumerRoot, { kind: "not_published", how: `${push}: ${redactText(err.message).slice(0, 300)}` });
    throw err;
  }
}

/**
 * Publishes a commit made straight on the default branch (setup's "commit
 * straight to it"): pushed there. When the host refuses (a
 * protected branch), the commit moves to a new policy branch, the default
 * branch goes back to the remote's, and it is published as a pull request
 * like any policy change, saying why.
 */
export async function publishDirect(consumerRoot: string, what: string, who: ConfigChangeActor, env: NodeJS.ProcessEnv = process.env, now: () => Date = () => new Date()): Promise<PolicyPublication> {
  if (!hasRemote(consumerRoot)) return { kind: "local" };
  const base = defaultBase(consumerRoot);
  const host = gitHostOf(consumerRoot);
  if (host === "none") return remember(consumerRoot, { kind: "not_published", how: `push ${base} to origin: certification reads the policy from ${trustedRef(consumerRoot, base)}` });
  let refused: string;
  try {
    const pushed = await callAdapter({ category: "git", impl: host, fn: "tera_git_branch_push", args: [base], repoRoot: consumerRoot, env, timeoutMs: ADAPTER_TIMEOUT_MS });
    const p = pushed.parsed as { ok?: boolean; detail?: string } | undefined;
    if (p?.ok === true) return remember(consumerRoot, { kind: "pushed", branch: base });
    refused = redactText(String(p?.detail ?? "the push was refused")).slice(0, 300);
  } catch (err) {
    if (!(err instanceof AdapterError)) throw err;
    refused = redactText(err.message).slice(0, 300);
  }
  const branch = policyBranchName(now());
  if (git(consumerRoot, ["branch", branch]).status !== 0 || git(consumerRoot, ["reset", "-q", "--hard", `origin/${base}`]).status !== 0 || git(consumerRoot, ["checkout", "-q", branch]).status !== 0) {
    return remember(consumerRoot, { kind: "not_published", how: `${base} refused the push (${refused}), and the commit could not be moved to a pull request branch: push it as a pull request by hand` });
  }
  const published = await publishPolicy(consumerRoot, what, who, env);
  return remember(consumerRoot, published.kind === "pull_request" ? { ...published, direct_refused: refused } : published);
}

/**
 * Brings the checked-out policy branch up to date with the default branch on
 * the host before it is pushed: a branch left behind conflicts with
 * what merged meanwhile, and a conflicting pull request gets no CI and never
 * merges (testbed PR #30). A merge, never a rebase, so the push stays a plain
 * one. Lessons only grow, so both sides' entries are kept (git's union
 * driver); any other conflict is aborted and named. Null when up to date.
 */
function catchUpWithBase(consumerRoot: string, base: string): string | null {
  const fetched = git(consumerRoot, ["fetch", "-q", "origin", base]);
  if (fetched.status !== 0) return `bring the policy branch up to date with ${base}: git fetch failed: ${redactText(fetched.stderr.trim()).slice(0, 300)}`;
  const remote = `refs/remotes/origin/${base}`;
  if (git(consumerRoot, ["merge-base", "--is-ancestor", remote, "HEAD"]).status === 0) return null;
  const attributes = join(runtimeDir(consumerRoot), "policy-merge.gitattributes");
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  writeFileSync(attributes, `${LESSONS_FILE} merge=union\n`);
  const merged = git(consumerRoot, ["-c", `core.attributesFile=${attributes}`, "-c", "user.name=terafactory", "-c", "user.email=terafactory@agents.terafactory.invalid", "merge", "-q", "--no-edit", remote]);
  if (merged.status === 0) return null;
  const conflicted = git(consumerRoot, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().split("\n").filter(Boolean);
  git(consumerRoot, ["merge", "--abort"]);
  return `the policy branch conflicts with ${base} in ${conflicted.join(", ") || "the working tree"}: a person changed the same setting there; merge ${base} into it and settle which value holds`;
}

function remember(consumerRoot: string, p: PolicyPublication): PolicyPublication {
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  writeFileSync(recordPath(consumerRoot), `${JSON.stringify({ ...p, at: new Date().toISOString() })}\n`);
  return p;
}

/** Whether setup's proposal of the project's checks waits for a person to apply it. */
function checksProposed(root: string): boolean {
  return readFindings(root).findings.some((f) => f.kind === "no_checks" && f.status === "open");
}

/**
 * Whether the remote's trusted branch holds the policy files the checkout
 * has (its policy branch, else its default branch), as the remote was last
 * fetched. Local git only; refresh()
 * fetches in the background.
 */
export function policyStatus(consumerRoot: string): PolicyStatus {
  // On the platform nothing waits on a merge (ADR-090): the settings, workflow and keyring it keeps apply at once.
  if (settingsManaged(consumerRoot)) {
    const last = lastPublication(consumerRoot);
    return { pending: false, trusted: null, ...(last?.kind === "pull_request" ? { obsolete_pull_request: { number: last.number, url: last.url } } : {}), ...(checksProposed(consumerRoot) ? { checks_proposed: true as const } : {}) };
  }
  if (!hasRemote(consumerRoot) || !existsSync(configPathFor(consumerRoot))) return { pending: false, trusted: null };
  const base = defaultBase(consumerRoot);
  const trusted = trustedRef(consumerRoot, base);
  const exists = git(consumerRoot, ["rev-parse", "--verify", "--quiet", trusted]).status === 0;
  const branch = currentBranch(consumerRoot);
  const local = isPolicyBranch(branch) ? branch : base;
  const same = exists && git(consumerRoot, ["diff", "--quiet", trusted, local, "--", ...policyPaths(consumerRoot)]).status === 0;
  const sync = lastSync.get(consumerRoot);
  const needsPull = sync?.kind === "needs_person" ? { needs_pull: sync.why } : {};
  if (same) return { pending: false, trusted, ...needsPull };
  const last = lastPublication(consumerRoot);
  const red = last?.kind === "pull_request" ? failingOnBase.get(consumerRoot) : undefined;
  // Each change waiting in the rolling policy pull request, with who made it (the commits' Tera-Operator trailer).
  const log = exists && local !== base ? git(consumerRoot, ["log", "--reverse", "--format=%s%x1f%(trailers:key=Tera-Operator,valueonly,separator=)%x1e", `${trusted}..${local}`]) : null;
  const changes = (log?.status === 0 ? log.stdout.split("\x1e") : []).map((r) => r.trim()).filter(Boolean).map((r) => {
    const [subject, by] = r.split("\x1f");
    return { subject: subject!.trim(), by: by?.trim() || null };
  });
  return {
    pending: true, trusted,
    ...(changes.length > 0 ? { changes } : {}),
    ...(red && last?.kind === "pull_request" && red.pr === last.number && red.checks.length > 0 ? { failing_on_base: red.checks } : {}),
    ...(last?.kind === "pull_request" && last.branch === local ? { pull_request: { number: last.number, url: last.url } } : {}),
    ...(last?.kind === "not_published" ? { how: last.how } : last?.kind === "pull_request" && last.branch === local ? {} : { how: `merge a pull request with the policy from ${local} into ${base}` }),
    ...needsPull,
  };
}

/**
 * Brings the checked-out default branch up to the trusted remote branch when
 * that is safe: a fast-forward when the remote contains it; a move
 * with `git reset --keep` when the remote already holds every file the
 * local-only commits changed, exactly as the local branch has it (a
 * squash-merged policy pull request). A checked-out policy branch whose
 * change the remote holds is left for the default branch and deleted first
 *; one still under review stays. Uncommitted work is never
 * overwritten; anything else is left for a person, with why.
 */
export function syncBase(consumerRoot: string): BaseSync {
  if (!hasRemote(consumerRoot) || !existsSync(configPathFor(consumerRoot))) return { kind: "in_step" };
  const base = defaultBase(consumerRoot);
  const trusted = trustedRef(consumerRoot, base);
  if (git(consumerRoot, ["rev-parse", "--verify", "--quiet", trusted]).status !== 0) return { kind: "in_step" };
  const branch = currentBranch(consumerRoot);
  if (isPolicyBranch(branch)) {
    // Settings the platform keeps are not the repository's to hold (ADR-085): a branch changing only them has nothing left to wait for.
    if (!heldBy(consumerRoot, trusted, branch, settingsManaged(consumerRoot) ? [CONFIG_FILE] : [])) return { kind: "in_step" };
    const back = git(consumerRoot, ["checkout", "-q", base]);
    if (back.status !== 0) return { kind: "needs_person", why: `${branch} was merged, but ${base} could not be checked out (${redactText(back.stderr.trim()).slice(0, 200)}); commit or stash your changes, then check out ${base}` };
    git(consumerRoot, ["branch", "-q", "-D", branch]);
    return { kind: "policy_merged", branch, base: syncBase(consumerRoot) };
  }
  const behind = git(consumerRoot, ["rev-list", "--count", `${base}..${trusted}`]).stdout.trim();
  if (behind === "0" || behind === "") return { kind: "in_step" };
  const pull = `git pull in ${base}`;
  if (git(consumerRoot, ["branch", "--show-current"]).stdout.trim() !== base) return { kind: "needs_person", why: `${base} is behind ${trusted} and another branch is checked out; check out ${base} and ${pull}` };
  const ahead = git(consumerRoot, ["rev-list", `${trusted}..${base}`]).stdout.split("\n").filter(Boolean);
  if (ahead.length === 0) {
    const ff = git(consumerRoot, ["merge", "--ff-only", "--quiet", trusted]);
    return ff.status === 0 ? { kind: "fast_forwarded" } : { kind: "needs_person", why: `${base} could not fast-forward to ${trusted} (${redactText(ff.stderr.trim()).slice(0, 200)}); ${pull}` };
  }
  if (!heldBy(consumerRoot, trusted, base, settingsManaged(consumerRoot) ? [CONFIG_FILE] : [])) return { kind: "needs_person", why: `${base} has ${ahead.length} commit(s) ${trusted} does not; ${pull}` };
  const moved = git(consumerRoot, ["reset", "--keep", "--quiet", trusted]);
  return moved.status === 0 ? { kind: "moved_to_remote" } : { kind: "needs_person", why: `moving ${base} to ${trusted} would overwrite uncommitted changes; commit or stash them, then ${pull}` };
}

/** Whether `trusted` holds every file the commits on `ref` it lacks changed, exactly as `ref` has them: merged, with a merge commit, squashed or rebased. */
function heldBy(consumerRoot: string, trusted: string, ref: string, except: readonly string[] = []): boolean {
  const ahead = git(consumerRoot, ["rev-list", `${trusted}..${ref}`]).stdout.split("\n").filter(Boolean);
  if (ahead.length === 0) return true;
  const all = [...new Set(ahead.flatMap((c) => git(consumerRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", c]).stdout.split("\n").filter(Boolean)))];
  const touched = all.filter((f) => !except.includes(f));
  if (all.length > 0 && touched.length === 0) return true;
  return touched.length > 0 && git(consumerRoot, ["diff", "--quiet", trusted, ref, "--", ...touched]).status === 0;
}

/** The last publication this floor made, or undefined when it made none (a save made elsewhere, or by hand). */
function lastPublication(consumerRoot: string): PolicyPublication | undefined {
  try {
    const record = JSON.parse(readFileSync(recordPath(consumerRoot), "utf8")) as PolicyPublication & { at?: string };
    // `at` is when it was written, for a person reading the file; the publication itself is the rest.
    delete record.at;
    return record;
  } catch {
    // No record yet, or a torn write: nothing to link.
    return undefined;
  }
}

const run = promisify(execFile);

/**
 * Reads the open policy pull request's checks: a required one failing there
 * fails on the default branch already, since the pull request changes only
 * terafactory's files (ADR-066 D8). A host that cannot be read leaves what
 * was known.
 */
export async function readPolicyPrChecks(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const last = lastPublication(consumerRoot);
  const host = gitHostOf(consumerRoot);
  if (last?.kind !== "pull_request" || host === "none" || !policyStatus(consumerRoot).pending) return;
  try {
    const r = await callAdapter({ category: "git", impl: host, fn: "tera_git_pr_checks", args: [String(last.number)], repoRoot: consumerRoot, env, timeoutMs: ADAPTER_TIMEOUT_MS });
    const body = r.parsed as { ok?: boolean; checks?: { name?: unknown; state?: unknown }[] } | undefined;
    if (body?.ok !== true) return;
    const required = new Set(requiredGates(consumerRoot));
    const failing = (body.checks ?? []).filter((c) => c.state === "fail" && typeof c.name === "string" && required.has(c.name)).map((c) => c.name as string);
    failingOnBase.set(consumerRoot, { pr: last.number, checks: [...new Set(failing)] });
  } catch (err) {
    // An unreachable host is the next refresh's to retry; the header keeps what it knew.
    if (!(err instanceof AdapterError)) throw err;
  }
}

/** certify.required_gates as the checkout holds them. */
function requiredGates(consumerRoot: string): string[] {
  const gates = parseDocument(readFileSync(configPathFor(consumerRoot), "utf8")).getIn(["certify", "required_gates"]) as { toJSON?: () => unknown } | undefined;
  const list = gates?.toJSON?.();
  return Array.isArray(list) ? list.filter((g): g is string => typeof g === "string") : [];
}

/** Re-reads the remote's default branch at most once per POLICY_REFRESH_MS, in the background. */
export function policyRefresher(consumerRoot: string, intervalMs = POLICY_REFRESH_MS): () => void {
  let last = 0;
  let running = false;
  return () => {
    if (running || Date.now() - last < intervalMs || !hasRemote(consumerRoot)) return;
    running = true;
    last = Date.now();
    const base = existsSync(configPathFor(consumerRoot)) ? defaultBase(consumerRoot) : null;
    const done = (): void => { running = false; };
    // With the remote re-read, a local default branch left behind by a merged policy pull request catches up.
    const fetched = (): void => {
      lastSync.set(consumerRoot, syncBase(consumerRoot));
      void readPolicyPrChecks(consumerRoot).then(done, done);
    };
    // A fetch that fails (offline, no access) leaves the last known state: the header then shows what was known.
    void run("git", ["fetch", "-q", "origin", ...(base ? [base] : [])], { cwd: consumerRoot, timeout: GIT_TIMEOUT_MS }).then(fetched, done);
  };
}
