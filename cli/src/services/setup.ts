// Setting a repository up from the browser (NFR-INSTALL-01): what
// `terafactory init` writes, with the project name and default branch taken
// from the repository, committed on that branch naming who set it up. The
// only terminal step left is starting terafactory; agent CLIs and their
// sign-in stay the vendors' (Settings checks and explains them). An empty
// folder or repository can instead start with the example project:
// the reference project committed with the chosen agent, signing on, and
// three tickets ready to build.

import { extensions } from "../extension/registry.ts";
import { hasNoCode } from "./repo-survey.ts";
import { seedCiProposalFinding } from "../bootstrap/findings.ts";
import { readCiProposal, writeCiProposal } from "./ci-proposal.ts";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { initSigning, keepSigningKeyring, keyFileName, SigningSetupError } from "../certify/signing-setup.ts";
import { runInit } from "../cli/init.ts";
import { loadConfig } from "../config/config-loader.ts";
import { setYamlPath, setYamlValue, YamlEditError } from "../config/yaml-edit.ts";
import type { CiReport } from "../config/config-loader.ts";
import { ciReportFor, withReportUpload } from "./ci-report-upload.ts";
import { detectChecks, type DetectedChecks } from "./detect-checks.ts";
import { githubSignedIn } from "./gh-auth.ts";
import { agentReadiness, type AgentReadiness } from "../harness/readiness.ts";
import { commitOnBranch, commitPolicy, ConfigCommitError, type ConfigChangeActor } from "./config-commit.ts";
import { toolsOf } from "../config/checks.ts";
import { agentsMdChecks } from "../cli/agents-md-check.ts";
import { toolchainOf, unrunnableTools } from "../runtime/runner/toolchain.ts";
import { defaultModelFor } from "./default-model.ts";
import { cachedCatalogs } from "./model-catalog.ts";
import { describeRunners, runnersFor } from "../loop/holdout-runners.ts";
import { mergeDecision, readMergeRules, type MergeRules } from "./merge-rules.ts";
import { baseRevision, narrativeFromSurvey, writeNarrative } from "./narrative.ts";
import { findGuidance, mapRepository, projectLanguages, REPOSITORY_FENCE_END, REPOSITORY_FENCE_START, runtimeLines, surveyMarkdown, type GuidanceFile, type RepoMap } from "./repo-survey.ts";
import { recipeFromConfigText } from "../bootstrap/recipe.ts";
import { dockerAvailable } from "../runtime/runner/services.ts";
import { pinImage, PROXY_IMAGE } from "../runtime/runner/docker.ts";
import { agentReadinessHere, SETTINGS_AGENTS, withChecks, type SettingsAgent } from "./settings.ts";
import { samplePeople, withMembers } from "./people.ts";
import { CONFIG_FILE, configPathFor, forgetSettings, settingsDirFor } from "../config/managed-settings.ts";
import { excludePlatformFiles, keepRepositorySettings } from "./settings-history.ts";
import { applyOrganizationDefaults } from "./organization-settings.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

export interface SetupStatus {
  readonly git: boolean;
  readonly configured: boolean;
  /** The project name the setup will record: package.json's, else the folder's. */
  readonly name: string;
  /** The branch checked out, which becomes project.default_base. */
  readonly branch: string | null;
  /** Tracked files with uncommitted changes; setup refuses to commit around them. */
  readonly dirty: readonly string[];
  /** What setup writes (existing files are kept or extended, never overwritten). */
  readonly writes: readonly string[];
  /** The remote's branches, any of which may be the project's default branch; none without a remote. */
  readonly branches?: readonly string[];
}

export class SetupError extends Error {
  constructor(message: string, readonly failure_mode: "setup.not_a_repository" | "setup.already_set_up" | "setup.no_branch" | "setup.dirty" | "setup.write_failed" | "setup.example_unavailable" | "setup.not_empty" | "setup.agent_not_ready" | "setup.no_such_branch") {
    super(message);
    this.name = "SetupError";
  }
}

// What init writes, as the page lists it; the commit holds exactly what init added or changed (see runSetup).
const WRITES = ["agentic.config.yaml", "WORKFLOW.md", "AGENTS.md", "AGENTS.memory.md", ".gitignore", ".env.example.tera", "docs/decisions/", "renovate.json"] as const;

function git(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return { ok: r.status === 0 && !r.error, out: (r.stdout ?? "").trim() };
}

function projectName(cwd: string): string {
  try {
    const name = (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { name?: unknown }).name;
    if (typeof name === "string" && name.trim() !== "") return name.replace(/^@[^/]+\//, "");
  } catch {
    // No package.json, or one that is not JSON: the folder names the project.
  }
  return basename(cwd);
}

/** Paths git reports as changed (`-z`, so no line is trimmed or quoted); untracked ones only with `untracked: "all"`. */
function changedPaths(cwd: string, untracked: "no" | "all"): string[] {
  const r = spawnSync("git", ["status", "--porcelain", "-z", `--untracked-files=${untracked}`], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  // Each entry is "XY path"; a rename's source follows as its own NUL-terminated field, which setup never produces.
  return (r.stdout ?? "").split("\0").filter((e) => e.length > 3).map((e) => e.slice(3));
}

/** Where the repository stands: is it one, is it set up, which branch, what is uncommitted. */
export function setupStatus(cwd: string): SetupStatus {
  const inside = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  const isRepo = inside.ok && inside.out === "true";
  const branch = isRepo ? git(cwd, ["branch", "--show-current"]).out || null : null;
  const dirty = isRepo ? changedPaths(cwd, "no") : [];
  return { git: isRepo, configured: existsSync(configPathFor(cwd)), name: projectName(cwd), branch, dirty, writes: [...WRITES], branches: isRepo ? remoteBranches(cwd) : [] };
}

/** The branches on origin, as this checkout last fetched them. */
function remoteBranches(cwd: string): string[] {
  const refs = git(cwd, ["for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/origin"]);
  return refs.ok ? refs.out.split("\n").filter((b) => b !== "" && b !== "HEAD").sort() : [];
}

/**
 * Makes `base` the branch setup works from and certification trusts
 *: checked out from origin, and origin/HEAD pointed at it in this
 * checkout, so a repository whose day-to-day branch is not GitHub's default
 * (Git Flow's develop) is set up on it. Refused on uncommitted changes, an
 * unknown branch, or a repository already set up.
 */
export function chooseSetupBase(cwd: string, base: unknown): SetupStatus {
  const s = setupStatus(cwd);
  if (s.configured) throw new SetupError("this repository is already set up", "setup.already_set_up");
  if (typeof base !== "string" || !(s.branches ?? []).includes(base)) throw new SetupError(`${String(base)} is not a branch on origin`, "setup.no_such_branch");
  if (s.dirty.length > 0) throw new SetupError(`commit or stash your changes first: ${s.dirty.join(", ")}`, "setup.dirty");
  const local = git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${base}`]).ok;
  const switched = git(cwd, local ? ["checkout", "-q", base] : ["checkout", "-q", "-b", base, `origin/${base}`]);
  if (!switched.ok) throw new SetupError(`${base} could not be checked out`, "setup.no_such_branch");
  git(cwd, ["remote", "set-head", "origin", base]);
  return setupStatus(cwd);
}

/**
 * Writes what init writes, with this repository's name and branch, applies
 * `plan` (the defaults setup decided) when given, and commits it all
 * on that branch naming `who`. Refused outside a repository, when it is
 * already set up, on a detached HEAD, or with uncommitted changes to tracked
 * files (the commit must hold only the setup).
 */
export async function runSetup(cwd: string, who: ConfigChangeActor, name?: string, plan?: SetupPlan, samples = false, direct = false): Promise<{ readonly created: readonly string[]; readonly committed: boolean; readonly decisions: readonly SetupDecision[] }> {
  const s = setupStatus(cwd);
  if (!s.git) throw new SetupError(`${cwd} is not a git repository; run terafactory inside the repository you want to set up`, "setup.not_a_repository");
  if (s.configured) throw new SetupError("this repository is already set up", "setup.already_set_up");
  if (!s.branch) throw new SetupError("no branch is checked out; check out the default branch first", "setup.no_branch");
  if (s.dirty.length > 0) throw new SetupError(`commit or stash your changes first, so the setup commit holds only the setup: ${s.dirty.join(", ")}`, "setup.dirty");
  // On the platform the checkout's own runtime and secrets are hidden from git here, never in the repository's .gitignore (ADR-090 D5).
  if (settingsDirFor(cwd) !== null) excludePlatformFiles(cwd);
  // Files the person already had lying around stay theirs: the commit holds only what init added or changed.
  const before = new Set(changedPaths(cwd, "all"));
  // The languages the manifests show, not the template's; a repository showing none keeps the template's.
  const result = runInit({ cwd, projectName: name?.trim() || s.name, defaultBase: s.branch, languages: projectLanguages(mapRepository(cwd)) });
  try {
    return await setUp();
  } catch (err) {
    // A setup that fails leaves the repository as it was, so it is not taken for set up.
    undoWrites(cwd, before);
    forgetSettings(cwd);
    if (err instanceof ConfigCommitError || err instanceof SigningSetupError || err instanceof YamlEditError) throw new SetupError(err.message, "setup.write_failed");
    throw err;
  }

  async function setUp(): Promise<{ readonly created: readonly string[]; readonly committed: boolean; readonly decisions: readonly SetupDecision[] }> {
    if (plan) await applyPlan(cwd, plan);
    extensions.setup()?.pair?.(cwd);
    // A sample sign-in per role for trying each view, beside the person setting up as an operator.
    if (samples) {
      const path = join(cwd, "agentic.config.yaml");
      writeFileSync(path, withMembers(readFileSync(path, "utf8"), [{ id: who.id, roles: ["admin", "engineering_lead"] }, ...samplePeople().filter((p) => p.id !== who.id)]));
    }
    // On the platform the settings are kept by it from the start (ADR-085): version 1, and the repository gets only its own files.
    // A new project starts from its organization's defaults (FR-SAAS-11).
    const projectDir = settingsDirFor(cwd);
    if (projectDir) applyOrganizationDefaults(join(cwd, CONFIG_FILE), dirname(dirname(projectDir)));
    const kept = projectDir !== null && keepRepositorySettings(cwd, process.env, "set up by terafactory") !== null;
    // On the platform setup writes nothing to the repository (ADR-090): what it decided is kept with the settings, its
    // workflow and notes were taken in above, and the checkout is put back as it was. Nothing is committed or published.
    if (kept) {
      keepSigningKeyring(cwd);
      undoWrites(cwd, before);
      return { created: [], committed: false, decisions: plan?.decisions ?? [] };
    }
    const written = changedPaths(cwd, "all").filter((p) => !before.has(p));
    // Straight onto the default branch when asked; else on a policy branch for its pull request.
    const committed = direct ? commitOnBranch(cwd, written, "Set up terafactory (terafactory floor)", who) : commitPolicy(cwd, written, "Set up terafactory (terafactory floor)", who);
    const sampleDecision: SetupDecision[] = samples ? [{ setting: "Sign-in", value: `you (${who.id}) as Admin and Engineering Lead, and a sample sign-in for each role`, why: "local sign-in, for development: sign in as each sample to see its role's view; change people in Settings" }] : [];
    return { created: [...result.created, ...result.updated], committed, decisions: [...(plan?.decisions ?? []), ...sampleDecision] };
  }
}

/** Puts back every path setup wrote that was not changed before it: unstaged, restored from HEAD when tracked, removed when new. */
function undoWrites(cwd: string, before: ReadonlySet<string>): void {
  // Twice: a file the setup's own .gitignore hid (its .env) shows once that file is restored.
  for (let pass = 0; pass < 2; pass++) {
    const written = changedPaths(cwd, "all").filter((p) => !before.has(p));
    if (written.length === 0) return;
    git(cwd, ["reset", "-q", "--", ...written]);
    for (const path of written) {
      if (git(cwd, ["cat-file", "-e", `HEAD:${path}`]).ok) git(cwd, ["checkout", "-q", "HEAD", "--", path]);
      else {
        rmSync(join(cwd, path), { recursive: true, force: true });
        pruneEmptyParents(cwd, path);
      }
    }
  }
}

/** Removes the folders `path` left empty, up to the checkout: a folder setup made for one file goes with it. */
function pruneEmptyParents(cwd: string, path: string): void {
  for (let dir = dirname(path); dir !== "." && dir !== "" && dir !== "/"; dir = dirname(dir)) {
    const abs = join(cwd, dir);
    if (!existsSync(abs) || readdirSync(abs).length > 0) return;
    rmSync(abs, { recursive: true, force: true });
  }
}

/** One default setup decided, in words, for the page to show before and after. */
export interface SetupDecision {
  readonly setting: string;
  readonly value: string;
  readonly why: string;
}

export interface SetupPlan {
  readonly terafactoryRoot: string;
  readonly harness: SettingsAgent | "none";
  readonly gitHost: "github" | "none";
  readonly checks: DetectedChecks;
  /** Certified on the repository's own pull request CI (ADR-066 D7): its jobs as gates, where their reports are, and the CI files that gain a report upload. */
  readonly ci?: { readonly gates: readonly string[]; readonly reports: Readonly<Record<string, CiReport>>; readonly edits: Readonly<Record<string, string>> };
  readonly sign: boolean;
  /** Whether the factory merges certified work: yes unless the branch's rules want a person (ADR-084). */
  readonly autoMerge: boolean;
  readonly decisions: readonly SetupDecision[];
  /** The CI toolchain's image the checks run in when tools are missing here (R2); pulled and pinned when set up. */
  readonly checksImage?: string;
  /** Where the signing key is kept, outside the repository; the person's config folder by default, the organization's on the platform. */
  readonly keyDir?: string;
  /** What setup found of the repository, written into AGENTS.md. */
  readonly survey?: { readonly map: RepoMap; readonly guidance: readonly GuidanceFile[] };
}

// A gate whose report setup records: a plain name keeps certify.ci_reports a plain YAML key.
const REPORTABLE_GATE = /^[A-Za-z0-9._-]{1,100}$/;

/** The CI plan: every pull request CI job a gate, and for each whose unit test step can write a report, the workflow edit that uploads it. */
function ciPlan(cwd: string, checks: DetectedChecks): NonNullable<SetupPlan["ci"]> | undefined {
  if (checks.ci_jobs.length === 0) return undefined;
  const reports: Record<string, CiReport> = {};
  const edits: Record<string, string> = {};
  for (const job of checks.ci_jobs) {
    if (!job.report || !REPORTABLE_GATE.test(job.gate)) continue;
    const withReport = { ...job, report: job.report };
    const report = ciReportFor(withReport);
    const path = join(".github", "workflows", job.file);
    const edited = withReportUpload(edits[path] ?? readFileSync(join(cwd, path), "utf8"), withReport, report);
    if (edited === null) continue;
    edits[path] = edited;
    reports[job.gate] = report;
  }
  return { gates: [...new Set(checks.ci_jobs.map((j) => j.gate))], reports, edits };
}

export interface PlanDeps {
  readonly readiness?: (agent: string) => AgentReadiness;
  /** Whether GitHub can be reached as this person: GH_TOKEN, or gh signed in. */
  readonly githubSignedIn?: () => boolean;
  /** Whether a program is installed on this machine (AC3). */
  readonly installed?: (tool: string) => boolean;
  /** Whether a Docker daemon answers here, so checks can run in a container (R2). */
  readonly docker?: () => boolean;
  /**
   * Set up on the hosted platform: GitHub is the organization's App
   * installation, the repository's pull request CI certifies, the agent runs
   * in a sandbox on the organization's own key (chosen in Settings), and the
   * signing key is kept in the organization's folder. Nothing on the server
   * is probed.
   */
  readonly hosted?: { readonly keyDir: string };
  /** The default branch's merge rules, read before planning; absent when the host was not asked. */
  readonly mergeRules?: MergeRules | null;
}

// `command -v` answers at once; a few seconds bounds a slow shell start.
const TOOL_PROBE_TIMEOUT_MS = 5_000;

/** Whether `tool` (a toolsOf name, safe to quote) is on this machine's PATH. */
function onPath(tool: string): boolean {
  return spawnSync("sh", ["-c", `command -v '${tool}' >/dev/null 2>&1`], { timeout: TOOL_PROBE_TIMEOUT_MS }).status === 0;
}


/**
 * What setup decides by itself, from the repository and this machine
 *: the agent that is ready, GitHub when origin is on GitHub and
 * this person is signed in, the checks the repository's CI or package.json
 * runs (all required, with a per-test report), signing on, certified work
 * merged by the factory (ADR-084). Nothing the repository does not show is decided.
 */
export function planSetupDefaults(cwd: string, terafactoryRoot: string, deps: PlanDeps = {}): SetupPlan {
  const hosted = deps.hosted;
  // The repository's shape and its own guidance, shown before anything is written.
  const survey = { map: mapRepository(cwd), guidance: findGuidance(cwd) };
  const probe = deps.readiness ?? ((a: string) => agentReadiness(a));
  // On the platform the server's own programs say nothing of the organization's agent.
  const agent = hosted ? undefined : SETTINGS_AGENTS.map((a) => probe(a)).find((r) => r.ready);
  const { onGithub, github } = githubReach(cwd, deps);
  // The branch checked out becomes the default branch: its pull requests' CI jobs are the checks.
  const branch = git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const checks = detectChecks(cwd, branch.ok && branch.out !== "" ? branch.out : undefined);
  const found = Object.keys(checks.checks);
  const reported = Object.entries(checks.checks).filter(([, c]) => c?.report);
  const needs = Object.entries(checks.checks).filter(([, c]) => (c?.needs ?? []).length > 0);
  // The programs the checks run that are not installed here, named before any ticket runs (AC3).
  const installed = deps.installed ?? onPath;
  const missing = hosted ? [] : Object.entries(checks.checks).flatMap(([name, c]) => toolsOf(c?.run ?? "").filter((t) => !installed(t)).map((t) => [name, t] as const));
  // Tools missing here and the CI's one toolchain known: the checks can run in its image instead (R2).
  const images = checks.toolchain_images ?? [];
  // Not when a check needs a service with no CI image: it would be one running on this machine, out of the container's reach.
  const hostService = Object.values(checks.checks).some((c) => (c?.needs ?? []).some((n) => !n.image));
  const checksImage = !hosted && missing.length > 0 && images.length === 1 && !hostService && (deps.docker ?? (() => dockerAvailable()))() ? images[0] : undefined;
  // On GitHub with a pull request CI, the CI's own runs certify: nothing to install here (ADR-066 D7).
  const ci = github ? ciPlan(cwd, checks) : undefined;
  // Merging as the branch's rules allow: the factory, unless a person must review.
  const merging = mergingPlan(deps.mergeRules ?? null, ci ? ci.gates : found.map((k) => `command.${k}`));
  if (ci) {
    const uploads = Object.entries(ci.reports);
    const decisions: SetupDecision[] = [
      agentDecision(agent, hosted),
      { setting: "Git host", value: "GitHub", why: hosted ? "through your organization's GitHub connection: each ticket becomes a pull request, and your CI runs on it" : "origin is on GitHub and you are signed in: each ticket becomes a pull request, and your CI runs on it" },
      { setting: "Certified on", value: `your CI: ${ci.gates.join(", ")}`, why: hosted ? "each pull request's own CI run, on the exact commit; your CI needs nothing new" : "each pull request's own CI run, on the exact commit; nothing needs installing or running on this machine" },
      uploads.length > 0
        ? hosted
          ? { setting: "Test report", value: uploads.map(([gate, r]) => `${gate}: ${r.format}, once your CI uploads it as ${r.artifact}`).join("; "), why: `so each acceptance criterion is checked by the test it names; terafactory does not change your repository, so the upload step for ${Object.keys(ci.edits).join(", ")} is offered on the Environment page as a pull request you can open` }
          : { setting: "Test report", value: uploads.map(([gate, r]) => `${gate}: ${r.format}, uploaded by your CI as ${r.artifact}`).join("; "), why: `so each acceptance criterion is checked by the test it names; setup adds the upload step to ${Object.keys(ci.edits).join(", ")} in its pull request, for you to review` }
        : { setting: "Test report", value: "none", why: "no CI job's tests are run by a runner whose report setup can add; a criterion naming a test cannot be certified until one is" },
      ...(found.length > 0 && !hosted ? [{ setting: "Local checks (optional)", value: found.map((k) => `command.${k}`).join(", "), why: "the same jobs on this machine, for quicker feedback before the CI; require them in Settings, and install their tools and services here first" }] : []),
      ...(checks.merges_itself.length > 0 ? [{ setting: "Merged by your CI", value: checks.merges_itself.map((j) => `${j.file} ${j.job}`).join("; "), why: "this job merges pull requests when their checks pass, so terafactory's (its setup included) merge without a person; turn it off to review them" }] : []),
      signingDecision(hosted),
      ...merging.decisions,
      ...surveyDecisions(survey, cwd, hosted),
    ];
    return { terafactoryRoot, harness: (agent?.agent as SettingsAgent | undefined) ?? "none", gitHost: "github", checks, ci, sign: true, autoMerge: merging.autoMerge, decisions, survey, ...(hosted ? { keyDir: hosted.keyDir } : {}) };
  }
  const decisions: SetupDecision[] = [
    agentDecision(agent, hosted),
    github ? { setting: "Git host", value: "GitHub", why: "origin is on GitHub and you are signed in: each ticket becomes a pull request, and your CI runs on it" }
      : { setting: "Git host", value: "none", why: onGithub ? "origin is on GitHub but gh is not signed in: run gh auth login, then connect GitHub in Connections" : "origin is not on GitHub: certified work stays on its branch in this repository" },
    found.length > 0 ? { setting: "Checks", value: found.map((k) => `command.${k}`).join(", "), why: checks.source?.startsWith(".github/") ? `each job ${checks.source} runs on a pull request, run as the job runs it; each required to certify` : `the commands ${checks.source} runs, each required to certify` } : (hasNoCode(cwd)
      ? { setting: "Checks", value: "none yet", why: "the repository has no code yet: the first ticket also sets up a CI workflow that lints and tests on pull requests; it cannot be certified, so you merge it, then choose its checks in Settings and later tickets are certified on them" }
      : { setting: "Checks", value: "none found", why: "no CI job this machine can run and no package.json show how to install and test; add the checks in Settings, where the agent can draft them for you to approve" }),
    reported.length > 0 ? { setting: "Test report", value: reported.map(([name, c]) => `${name}: ${c!.report!.format} at ${c!.report!.path}`).join("; "), why: "so each acceptance criterion is checked by the test it names" } : { setting: "Test report", value: "none", why: "the test runner is not one whose report setup can add; set it on the check in Settings" },
    ...(needs.length > 0 ? [{ setting: "Needs running", value: needs.map(([name, c]) => `${name}: ${c!.needs!.map((n) => `${n.name} at ${n.host}:${n.port}`).join(", ")}`).join("; "), why: needs.every(([, c]) => c!.needs!.every((n) => n.image)) ? "the services the CI starts for these jobs; terafactory starts each from its CI image with Docker for the check and stops it after (terafactory doctor checks Docker answers)" : "the services the CI starts for these jobs; one with no CI image must be running on this machine (terafactory doctor checks), or a unit stops for Repair environment" }] : []),
    ...(checksImage ? [{ setting: "Checks in a container", value: checksImage, why: "the checks need programs this machine does not have; they run in the CI's own toolchain image (pulled and pinned by digest when you set up), with only this repository mounted, reaching only the package registries, and a cache kept for the next run" }] : []),
    ...(missing.length > 0 && !checksImage ? [{ setting: "Not installed here", value: [...new Set(missing.map(([, t]) => t))].map((t) => `${t} (${missing.filter(([, x]) => x === t).map(([n]) => `command.${n}`).join(", ")})`).join("; "), why: "programs these checks run that this machine does not have; install them before a ticket runs, or its unit stops for Repair environment" }] : []),
    ...(checks.skipped.length > 0 ? [{ setting: "Not checked here", value: checks.skipped.map((j) => `${j.job} (${j.reason})`).join("; "), why: "CI jobs this machine cannot run as a check; add one in Settings if it can" }] : []),
    ...(checks.merges_itself.length > 0 ? [{ setting: "Merged by your CI", value: checks.merges_itself.map((j) => `${j.file} ${j.job}`).join("; "), why: "this job merges pull requests when their checks pass, so terafactory's (its setup included) merge without a person; turn it off to review them" }] : []),
    ...(checks.toolchain.length > 0 ? [{ setting: "Left to this machine", value: checks.toolchain.join("; "), why: "CI steps that install the CI machine's own tools; install them here once" }] : []),
    signingDecision(hosted),
    ...merging.decisions,
    ...surveyDecisions(survey, cwd, hosted),
  ];
  return { terafactoryRoot, harness: (agent?.agent as SettingsAgent | undefined) ?? "none", gitHost: github ? "github" : "none", checks, sign: true, autoMerge: merging.autoMerge, decisions, survey, ...(checksImage ? { checksImage } : {}), ...(hosted ? { keyDir: hosted.keyDir } : {}) };
}

/** Whether origin is on GitHub, and whether GitHub can be reached as this person (or as the platform's App). */
function githubReach(cwd: string, deps: PlanDeps): { readonly onGithub: boolean; readonly github: boolean } {
  const origin = git(cwd, ["remote", "get-url", "origin"]);
  const onGithub = origin.ok && /github\.com[:/]/.test(origin.out);
  return { onGithub, github: onGithub && (deps.hosted ? true : (deps.githubSignedIn ?? (() => githubSignedIn()))()) };
}

/**
 * The plan's inputs with the default branch's merge rules read from the
 * host, for a caller that can wait on the host; planning itself
 * reads nothing remote. Not on GitHub, or not signed in, the rules stay unread.
 */
export async function planDepsWithRules(cwd: string, terafactoryRoot: string, deps: PlanDeps = {}): Promise<PlanDeps> {
  if (deps.mergeRules !== undefined || !githubReach(cwd, deps).github) return deps;
  const branch = git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch.ok || branch.out === "") return deps;
  return { ...deps, mergeRules: await readMergeRules({ consumerRoot: cwd, branch: branch.out, gitHost: "github", terafactoryRoot }) };
}

/** Merging as the branch's rules allow, in the setup's words; with no rules read, as ADR-084 chose. */
function mergingPlan(rules: MergeRules | null, gates: readonly string[]): { readonly autoMerge: boolean; readonly decisions: readonly SetupDecision[] } {
  if (rules === null) return { autoMerge: true, decisions: [{ setting: "Merging", value: "by the factory, once certified", why: "a change is merged into the default branch only when terafactory certifies it; turn merging off in Settings to have a person merge each one instead" }] };
  const d = mergeDecision(rules, gates);
  return {
    autoMerge: d.auto_merge,
    decisions: [
      { setting: "Merging", value: d.auto_merge ? "by the factory, once certified" : "by a person, each certified change", why: d.why },
      ...(d.checks_not_gated.length > 0 ? [{ setting: `Required by ${rules.branch}`, value: d.checks_not_gated.join(", "), why: "status checks the branch requires that are not among the gates the factory waits for; a merge waits on them too, so name them in certify.required_gates or drop them from the branch's rules" }] : []),
    ],
  };
}

/** The repository as setup found it, in words for the setup screen. */
function surveyDecisions(survey: NonNullable<SetupPlan["survey"]>, cwd: string, hosted?: PlanDeps["hosted"]): SetupDecision[] {
  const stacks = survey.map.stacks.map((st) => `${st.language}${st.dir === "." ? "" : ` in ${st.dir}/`}`);
  const runners = runnersFor(survey.map.stacks);
  // Lines of the repository's own AGENTS.md that tell agents the opposite of how the loop works: said before anything is written.
  const against = agentsMdChecks(cwd).filter((c) => c.advisory);
  // On the platform each ticket's sandbox carries the stack's toolchain, built once.
  const sandbox = hosted ? toolchainOf(cwd) : null;
  return [
    ...(sandbox ? [{ setting: "Sandbox", value: sandbox.label || "terafactory's own image (Node, git, Python 3)", why: "each ticket runs in a fresh sandbox with this toolchain, read from your manifests and CI, built once and reused; package downloads are kept between tickets" }] : []),
    ...(against.length > 0 ? [{ setting: "AGENTS.md says otherwise", value: `${against.length} line${against.length === 1 ? "" : "s"}: ${against.slice(0, 3).map((c) => c.name.replace(/^AGENTS\.md line (\d+) contradicts the loop$/, "line $1")).join(", ")}${against.length > 3 ? ", …" : ""}`, why: `they describe another process (${against[0]!.detail?.split(": ").slice(1).join(": ").replace(/\. Remove or reword it.*$/, "") ?? "another pipeline"}); every agent reads AGENTS.md on every ticket, so reword or remove them after setup; terafactory doctor lists each one` }] : []),
    { setting: "Repository", value: stacks.length > 0 ? stacks.join(", ") : "no manifest found", why: "from its manifests and CI; written into AGENTS.md for every agent, to correct there if it is wrong" },
    // How it runs and what it talks to, from its container, deploy and example-environment files; names only, never a value.
    ...runtimeLines(survey.map.runtime).map((line) => ({ setting: line.slice(0, line.indexOf(":")), value: line.slice(line.indexOf(":") + 2), why: "from the repository's own files; written into AGENTS.md so the builder and the inspector know what the project runs with and talks to" })),
    // Every change is inspected, and its holdout tests run as the repository's own manifests show (ADR-083): said here, never asked.
    { setting: "Inspection", value: "every change, by the builder's agent in a separate session", why: "a second session writes holdout tests from each ticket's criteria, which the builder never sees; choose another vendor in Settings once one is signed in, or turn it off there" },
    { setting: "Holdout tests", value: runners.length > 0 ? describeRunners(runners).join("; ") : "no stack found: run with project.commands.test_unit when declared", why: "detected from the repository's manifests at its default branch; a test_commands entry in agentic.config.yaml overrides it" },
    survey.guidance.length > 0
      ? { setting: "Its own guidance", value: survey.guidance.map((g) => g.path).join(", "), why: "instructions its people wrote for agents and contributors; every agent session is given them, whichever agent runs, and they stay where they are" }
      : { setting: "Its own guidance", value: "none found", why: "no CLAUDE.md, Cursor or Copilot rules, GEMINI.md or CONTRIBUTING.md; AGENTS.md is where to write some" },
    // Whether the project has been run (BOOT.1): setup reads files; only a bootstrap proves they work.
    environmentDecision(cwd, hosted !== undefined),
    { setting: "Codebase narrative", value: "from the survey, in AGENTS.md", why: "what the repository is, how it runs and how its tests are written, for every agent session and the inspector; ask the agent to draft a fuller one in Settings and approve it there" },
  ];
}

/** What setup says of the environment: proven by a bootstrap, or not yet run, and the one command that proves it. */
function environmentDecision(cwd: string, hosted: boolean): SetupDecision {
  if (hosted) return { setting: "Environment", value: "proven next", why: "setup only reads files; the step after it has a worker run the project's own install, build and tests in your organization's sandbox, repairs the recipe until their exit codes agree, and records the baseline every ticket starts from" };
  let proven: string | null = null;
  try {
    const path = configPathFor(cwd);
    const r = existsSync(path) ? recipeFromConfigText(readFileSync(path, "utf8")) : null;
    if (r && r.ok && r.recipe.workspaces.length > 0) proven = r.recipe.provenance?.recipe_digest?.slice(0, 19) ?? "recorded";
  } catch {
    // An unreadable config shows nothing proven.
  }
  return proven
    ? { setting: "Environment", value: `proven (recipe ${proven})`, why: "a bootstrap ran this project's install, build and tests and recorded how; prove it again on the Environment page, or with terafactory bootstrap" }
    : { setting: "Environment", value: "proven next", why: "setup only reads files; the step after it runs the project's own install, build and tests, repairs the recipe until their exit codes agree, and records the baseline every ticket starts from. Watch it on the Environment page, or run terafactory bootstrap" };
}

function agentDecision(agent: AgentReadiness | undefined, hosted: PlanDeps["hosted"]): SetupDecision {
  if (hosted) return { setting: "Agent", value: "chosen in Settings", why: "add your organization's model key in this project's Connections, then choose the agent in Settings; it runs in a fresh sandbox for each ticket" };
  return agent ? { setting: "Agent", value: agent.agent, why: `installed and signed in${agent.version ? ` (${agent.version})` : ""}` } : { setting: "Agent", value: "none yet", why: "no agent is installed and signed in here; choose one in Settings once it is" };
}

function signingDecision(hosted: PlanDeps["hosted"]): SetupDecision {
  return { setting: "Signing", value: "on", why: hosted ? "certificates are signed with your organization's own key, kept on the platform outside the repository; its public half is committed for anyone to verify" : "certificates are signed with a key kept outside the repository, in ~/.config/terafactory/keys" };
}


/** Writes the plan into the configuration init just wrote, then turns signing on; everything is committed with the setup. */
async function applyPlan(cwd: string, plan: SetupPlan): Promise<void> {
  const path = join(cwd, "agentic.config.yaml");
  let text = readFileSync(path, "utf8");
  text = setYamlValue(text, "factory", "harness", plan.harness);
  // On the platform every agent runs on a named model, never the vendor's own default: a project starts on a balanced one, shown on Settings to change (ADR-095).
  if (settingsDirFor(cwd) !== null) {
    const chosen = defaultModelFor(plan.harness, cachedCatalogs(cwd)[plan.harness]?.catalog);
    if (chosen?.model) text = setYamlPath(text, ["factory", "models", plan.harness, "model"], chosen.model);
    if (chosen?.reasoning_effort) text = setYamlPath(text, ["factory", "models", plan.harness, "reasoning_effort"], chosen.reasoning_effort);
  }
  text = setYamlValue(text, "project", "git_host", plan.gitHost);
  text = setYamlValue(text, "factory", "auto_merge", plan.autoMerge);
  // What an extension read in the repository is switched on from the first setup.
  if (plan.survey?.map.extension) text = extensions.setup()?.withOn?.(text) ?? text;
  const checks = Object.entries(plan.checks.checks).map(([name, c]) => ({ name, run: c!.run, ...(c!.steps ? { steps: c!.steps } : {}), ...(c!.env ? { env: c!.env } : {}), ...(c!.report ? { report: c!.report } : {}), ...(c!.needs ? { needs: c!.needs } : {}), ...(c!.narrow ? { narrow: c!.narrow } : {}) }));
  if (checks.length > 0) text = withChecks(text, checks);
  // Certified on the CI's own runs, the local checks stay as an optional pre-check; otherwise they are what certifies.
  // A check whose program the project's sandbox will never have (helm for a Go repository) certifies nothing and holds every ticket: not required.
  const toolchain = toolchainOf(cwd);
  const required = plan.ci ? plan.ci.gates : checks.filter((c) => unrunnableTools(toolsOf(c.run), toolchain).length === 0).map((c) => `command.${c.name}`);
  if (required.length > 0) text = setYamlValue(text, "certify", "required_gates", required);
  // On the platform the CI is not edited (ADR-090 D6): the upload is proposed, and certification reads no report the CI does not upload yet.
  const proposeCi = settingsDirFor(cwd) !== null && Object.keys(plan.ci?.edits ?? {}).length > 0;
  for (const [gate, r] of Object.entries(proposeCi ? {} : (plan.ci?.reports ?? {}))) {
    for (const [k, v] of Object.entries(r)) text = setYamlPath(text, ["certify", "ci_reports", gate, k], v);
  }
  // The toolchain image and the egress proxy's, pinned now; one Docker cannot pull leaves the checks to this machine (R2).
  const image = plan.checksImage ? pinImage(plan.checksImage) : null;
  const proxy = image ? pinImage(PROXY_IMAGE) : null;
  if (image && proxy) {
    text = setYamlPath(text, ["runner", "checks_container", "image"], image);
    text = setYamlPath(text, ["runner", "checks_container", "proxy_image"], proxy);
  }
  writeFileSync(path, text);
  if (proposeCi) {
    writeCiProposal(cwd, plan.ci!.edits, plan.ci!.reports);
    seedCiProposalFinding(cwd, readCiProposal(cwd)!, new Date());
  } else for (const [file, edited] of Object.entries(plan.ci?.edits ?? {})) writeFileSync(join(cwd, file), edited);
  if (plan.survey) {
    writeSurvey(cwd, plan.survey);
    // A first narrative from the survey alone; the agent drafts a fuller one from Settings for a person to approve.
    writeNarrative(cwd, narrativeFromSurvey(plan.survey.map, plan.survey.guidance), { date: new Date().toISOString().slice(0, 10), base: baseRevision(cwd), by: "the survey" });
  }
  const config = await loadConfig(cwd, plan.terafactoryRoot);
  if (plan.sign) initSigning({ repoRoot: cwd, projectName: config.project.name, keyringPath: config.signing.keyring, commit: false, ...(plan.keyDir ? { keyPath: join(plan.keyDir, keyFileName(config.project.name)) } : {}) });
}

/** Puts the repository's survey into AGENTS.md, replacing an earlier one. */
function writeSurvey(cwd: string, survey: NonNullable<SetupPlan["survey"]>): void {
  const path = join(cwd, "AGENTS.md");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const block = surveyMarkdown(survey.map, survey.guidance);
  const start = existing.indexOf(REPOSITORY_FENCE_START);
  const end = existing.indexOf(REPOSITORY_FENCE_END);
  writeFileSync(path, start >= 0 && end > start ? existing.slice(0, start) + block + existing.slice(end + REPOSITORY_FENCE_END.length) : `${existing}${existing.endsWith("\n") || existing === "" ? "" : "\n"}\n${block}\n`);
}

/** The reference project inside the installed package (package.json `files`). */
const EXAMPLE_DIR = join("examples", "demo-spec");
// A source checkout's build output and local files; the package holds none of them.
const EXAMPLE_SKIP: ReadonlySet<string> = new Set(["node_modules", ".env", "test-results.xml", ".terafactory"]);
// Folder litter that does not make a folder someone's project.
const IGNORABLE: ReadonlySet<string> = new Set([".git", ".DS_Store"]);
export const EXAMPLE_BRANCH = "main";
// npm never packs a .gitignore, so the installed example has none: setup writes it (kept equal to examples/demo-spec/.gitignore by a test).
export const EXAMPLE_GITIGNORE = "node_modules/\n.env\ntest-results.xml\n";

export interface ExampleStatus {
  readonly available: boolean;
  /** Only an empty folder or an empty repository, so nothing of anyone's is overwritten. */
  readonly allowed: boolean;
  readonly reason: string | null;
  /** Setup makes this folder a repository of its own: it is not one, or only a folder inside another (whose files are never touched). */
  readonly init: boolean;
  readonly agents: readonly AgentReadiness[];
}

export interface ExampleInput {
  readonly agent: SettingsAgent | "none";
  /** Create a signing key outside the repository and commit its public half. */
  readonly sign: boolean;
}

export interface ExampleDeps {
  readonly readiness?: (agent: string) => AgentReadiness;
  /** On the hosted platform every project starts from an idea, a repository or legacy code (ADR-108): the example is not offered. */
  readonly hosted?: boolean;
}

/** Nothing in the folder but git's own directory and system litter. */
export function folderEmpty(cwd: string): boolean {
  return readdirSync(cwd).every((n) => IGNORABLE.has(n));
}

/** Whether `cwd` is the top level of its own repository, not a folder inside another one. */
function ownRepository(cwd: string): boolean {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  return top.ok && realpathSync(top.out) === realpathSync(cwd);
}

/** Whether this folder can start with the example project, and which agents could build it. */
export function exampleStatus(cwd: string, terafactoryRoot: string, deps: ExampleDeps = {}): ExampleStatus {
  // On a server an agent runs on the credential the company saved, never on a sign-in to the server's own CLI.
  const probe = deps.readiness ?? ((a: string) => agentReadinessHere(cwd, a));
  const agents = SETTINGS_AGENTS.map((a) => probe(a));
  const available = !deps.hosted && existsSync(join(terafactoryRoot, EXAMPLE_DIR, "agentic.config.yaml"));
  const s = setupStatus(cwd);
  const own = ownRepository(cwd);
  const tracked = own && git(cwd, ["ls-files"]).out !== "";
  const reason = deps.hosted ? "on terafactory a project starts from an idea, a repository or legacy code"
    : !available ? "this installation does not include the example project"
    : s.configured ? "this repository is already set up"
    : tracked || !folderEmpty(cwd) ? "the example project goes into an empty folder or repository, so none of your files are overwritten; start terafactory in a new empty folder"
    : own && !s.branch ? "no branch is checked out"
    : null;
  return { available, allowed: reason === null, reason, init: !own, agents };
}

/**
 * Writes the reference project into this empty folder or repository (a
 * folder becomes a repository on main), sets the chosen agent, commits it on
 * the branch naming `who`, and, when asked, turns signing on. Refused when
 * the folder is not empty or the agent cannot work here.
 */
export async function runExampleSetup(cwd: string, terafactoryRoot: string, who: ConfigChangeActor, input: ExampleInput, deps: ExampleDeps = {}): Promise<{ readonly created: readonly string[]; readonly committed: boolean; readonly signing_key: string | null }> {
  const status = exampleStatus(cwd, terafactoryRoot, deps);
  if (!status.available) throw new SetupError(status.reason!, "setup.example_unavailable");
  if (!status.allowed) throw new SetupError(status.reason!, status.reason === "this repository is already set up" ? "setup.already_set_up" : "setup.not_empty");
  if (input.agent !== "none") {
    const ready = status.agents.find((a) => a.agent === input.agent);
    if (!ready?.ready) throw new SetupError(`${input.agent} cannot work on this machine yet: ${ready?.fix ?? "not ready"}`, "setup.agent_not_ready");
  }
  // Inside another repository the example gets its own, so nothing is ever committed to the outer one.
  if (status.init && !git(cwd, ["init", "-q", "-b", EXAMPLE_BRANCH]).ok) throw new SetupError(`git init failed in ${cwd}`, "setup.write_failed");
  const branch = setupStatus(cwd).branch ?? EXAMPLE_BRANCH;
  cpSync(join(terafactoryRoot, EXAMPLE_DIR), cwd, { recursive: true, filter: (src) => !EXAMPLE_SKIP.has(basename(src)) });
  if (!existsSync(join(cwd, ".gitignore"))) writeFileSync(join(cwd, ".gitignore"), EXAMPLE_GITIGNORE);
  const configPath = join(cwd, "agentic.config.yaml");
  let config = setYamlValue(readFileSync(configPath, "utf8"), "factory", "harness", input.agent);
  if (branch !== EXAMPLE_BRANCH) config = setYamlValue(config, "project", "default_base", branch);
  writeFileSync(configPath, config);
  const written = changedPaths(cwd, "all");
  try {
    const committed = commitPolicy(cwd, written, "Start with the example project (terafactory floor)", who);
    if (!input.sign) return { created: written, committed, signing_key: null };
    const loaded = await loadConfig(cwd, terafactoryRoot);
    const signed = initSigning({ repoRoot: cwd, projectName: loaded.project.name, keyringPath: loaded.signing.keyring, commit: true, who });
    return { created: written, committed, signing_key: signed.keyId };
  } catch (err) {
    if (err instanceof ConfigCommitError || err instanceof SigningSetupError) throw new SetupError(err.message, "setup.write_failed");
    throw err;
  }
}
