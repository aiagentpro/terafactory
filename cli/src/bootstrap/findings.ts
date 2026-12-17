// Findings (BOOT.4, docs/bootstrap-loop.md §9): what a bootstrap saw that it
// could not or should not fix by itself, each with a proposed fix the person
// can apply, raise as a story, or dismiss. Typed and fingerprinted, so a
// re-run updates a finding instead of raising it twice, and a finding that
// stopped being true is marked resolved. A finding never carries a secret:
// every excerpt is redacted before it is kept.

import type { CiRead } from "./ci-read.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { redactText } from "../harness/redaction.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { BootstrapResult, BuiltOnly } from "./loop.ts";
import { PACKAGE_REGISTRIES } from "../runtime/runner/docker.ts";
import type { Recipe } from "./recipe.ts";
import { compareVersions, type HostToolchain } from "./host-toolchain.ts";
import type { CiReport } from "../config/config-loader.ts";
import type { CiProposal } from "../services/ci-proposal.ts";
import { ciGaps, type CheckKind, type CiCoverage } from "../services/ci-pipelines.ts";
import { extensions } from "../extension/registry.ts";

export const FINDINGS_SCHEMA_VERSION = 1 as const;
const FINDINGS_FILE = "findings.json";

export const FINDING_KINDS = [
  "red_base",
  "no_tests",
  "no_test_command",
  "flaky_tests",
  "unpinned_toolchain",
  "missing_external_input",
  "uncovered_workspace",
  "stack_unsupported",
  "unconverged",
  "no_holdout_runner",
  "no_checks",
  // No scanner is chosen for any security gate: setup proposes the ones that fit the stacks it found (ADR-117).
  "no_scanners",
  "ci_job_not_reproducible",
  // The repository's CI systems, or its CI and its manifests, check different things.
  "ci_inconsistent",
  "egress_blocked",
  "ci_report_upload",
  "duplicated_check",
  "required_check_unrunnable",
  // The checks run on this machine and its runtime is older than the project states, or a program they call is not installed.
  "toolchain_mismatch",
] as const;
/** Finding kinds a registered extension adds; it declares them by merging into this interface (ADR-121 D5). */
export interface ExtensionFindingKinds {}
export type FindingKind = (typeof FINDING_KINDS)[number] | keyof ExtensionFindingKinds;

export type Severity = "low" | "medium" | "high";
export const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { low: 0, medium: 1, high: 2 };

export type FixType = "recipe_patch" | "config_change" | "repo_change" | "external_input";

/** A change terafactory can make itself, on the policy branch. */
export type ConfigChange =
  /** The commands of the recipe as the project's checks. */
  | {
    readonly kind: "set_checks";
    readonly checks: Readonly<Record<string, { readonly run: string; readonly report?: { readonly format: string; readonly path: string }; readonly env?: Readonly<Record<string, string>> }>>;
    /** Added to certify.required_gates, as setup does for the checks it finds. */
    readonly require: readonly string[];
  }
  /** Hosts the checks container may reach beyond the package registries: a policy change, so a person applies it. */
  | { readonly kind: "add_egress"; readonly hosts: readonly string[] }
  /** The CI step that uploads each job's test report, opened as one pull request a person asked for (ADR-090 D6). */
  | { readonly kind: "open_ci_pull_request"; readonly edits: Readonly<Record<string, string>> }
  /** The reports the default branch's CI now uploads, read by certification (certify.ci_reports). */
  | { readonly kind: "set_ci_reports"; readonly reports: Readonly<Record<string, CiReport>> }
  /** Required gates taken out of certify.required_gates: local checks the CI's own required check run already covers. */
  | { readonly kind: "drop_required_gates"; readonly gates: readonly string[] }
  /** The scanner for each security gate, and the gates required to certify (ADR-117). */
  | { readonly kind: "set_security"; readonly scanners: Readonly<Partial<Record<"sast" | "secrets" | "deps", string>>>; readonly require: readonly string[] }
  | ExtensionChange;

/** Config changes a registered extension adds, by kind; it declares them by merging into this interface (ADR-121 D5). */
export interface ExtensionChanges {}
export type ExtensionChange = { [K in keyof ExtensionChanges]: { readonly kind: K } & ExtensionChanges[K] }[keyof ExtensionChanges];

export interface Fix {
  readonly type: FixType;
  readonly detail: string;
  readonly auto_applicable: boolean;
  readonly change?: ConfigChange;
}

export type FindingStatus = "open" | "applied" | "raised" | "dismissed" | "resolved";

export interface Finding {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: FindingKind;
  readonly severity: Severity;
  readonly title: string;
  readonly detail: string;
  readonly workspace?: string;
  /** Redacted excerpts that show it. */
  readonly evidence: readonly string[];
  readonly fix: Fix;
  /** When the finding is fixed, as a criterion a ticket can prove (a command passing in its workspace); absent: the next proof no longer reporting it. */
  readonly acceptance?: string;
  readonly status: FindingStatus;
  /** The tracker key once raised as a story. */
  readonly ticket?: string;
  /** The pull request applying it opened, for a fix that is a change to the repository (ADR-090 D6). */
  readonly pull_request?: { readonly number: number; readonly url: string };
  readonly dismissed?: { readonly by: string; readonly reason: string; readonly at: string };
  readonly first_seen: string;
  readonly last_seen: string;
}

export interface FindingsFile {
  readonly schema_version: typeof FINDINGS_SCHEMA_VERSION;
  readonly findings: readonly Finding[];
}

const fingerprintOf = (kind: FindingKind, scope: string): string => createHash("sha256").update(`${kind}\0${scope}`).digest("hex");
const idOf = (fingerprint: string): string => `bf-${fingerprint.slice(0, 12)}`;
const MAX_EVIDENCE = 8;
const MAX_EVIDENCE_CHARS = 400;
const clip = (lines: readonly string[]): string[] => lines.slice(0, MAX_EVIDENCE).map((l) => redactText(l).slice(0, MAX_EVIDENCE_CHARS));

export interface FindingContext {
  /** Names of the checks `project.commands` already holds; none: the project has no checks. */
  readonly configChecks: readonly string[];
  /** CI jobs the project's own workflows run that this machine cannot reproduce, with the reason. */
  readonly ciSkipped?: readonly { readonly job: string; readonly reason: string }[];
  /** Stacks that have a holdout runner detected from manifests, by folder. */
  readonly detectedHoldout: ReadonlySet<string>;
  /** The CI change setup proposed on the platform, and whether the default branch's CI already uploads its reports. */
  readonly ciProposal?: { readonly proposal: CiProposal; readonly uploaded: boolean };
  /** Each CI system the repository defines and what it checks, and what the manifests declare. */
  readonly ciCoverage?: CiCoverage;
  /** What the repository's own CI showed on its default branch: each failing check is a defect of the repository. */
  readonly ci?: CiRead;
  /** What to do to give the project an agent; "choose one in Settings" when absent. */
  readonly noAgentStep?: string;
  /** Required local checks that re-run a CI job that is also required. */
  readonly duplicatedChecks?: readonly { readonly check: string; readonly gate: string; readonly job: string }[];
  /** Required local checks that run a program no sandbox of this project will have (helm for a Go change, a runtime the repository shows none of): they could never pass. */
  readonly unrunnableRequired?: readonly { readonly gate: string; readonly tools: readonly string[] }[];
  /** What a registered extension kept of its index and proof; its drafts are made from it. */
  readonly extension?: unknown;
  /** Stacks the survey found that no sandbox of terafactory carries yet, with their folders. */
  readonly unsupported?: readonly { readonly stack: string; readonly dirs: readonly string[] }[];
  /** What this machine has, when the proof ran on it (no sandbox): compared with the versions the project states. */
  readonly host?: HostToolchain;
  /** The scanner each security gate runs now; absent or all none, setup proposes them. */
  readonly security?: { readonly sast: string; readonly secrets: string; readonly deps: string };
  readonly now: Date;
}

// The languages terafactory's static analysis reads (Bandit, eslint-plugin-security, Opengrep on its own rules, ADR-117).
const SCANNED_STACKS: ReadonlySet<string> = new Set(["python", "javascript", "typescript", "go", "java", "kotlin", "ruby", "php", "dotnet"]);

/**
 * The scanners that fit a recipe's stacks, for a project that has chosen
 * none: secrets for every project, static analysis where terafactory's
 * scanners read a language it has, and dependencies where it has packages.
 * Each chosen gate is proposed as required, so a finding stops a change.
 */
export function scannersFor(recipe: Recipe): Extract<ConfigChange, { kind: "set_security" }> {
  const stacks = new Set(recipe.workspaces.map((w) => w.stack));
  const scanners: Record<string, string> = { secrets: "gitleaks" };
  if ([...stacks].some((st) => SCANNED_STACKS.has(st))) scanners["sast"] = "terafactory";
  if (recipe.workspaces.some((w) => w.install)) scanners["deps"] = "trivy";
  return { kind: "set_security", scanners, require: Object.keys(scanners).map((k) => `security.${k}`) };
}

/** A finding before it is fingerprinted and dated; `scope` identifies it across runs. */
export type Draft = Omit<Finding, "id" | "fingerprint" | "status" | "first_seen" | "last_seen"> & { readonly scope: string };

/**
 * Checks as the project's own commands, derived from a recipe: one per workspace and step that has a command. A
 * workspace whose tests fail on the base (`redBase`) keeps its check but is not required to certify: requiring it
 * would hold every ticket on a failure that was there before it (ADR-097).
 */
export function checksFromRecipe(recipe: Recipe, redBase: ReadonlySet<string> = new Set(), built: readonly BuiltOnly[] = [], ranNothing: ReadonlySet<string> = new Set()): Extract<ConfigChange, { kind: "set_checks" }> {
  const checks: Record<string, { run: string; report?: { format: string; path: string }; env?: Record<string, string> }> = {};
  // What the proof ran with (a plain value or a placeholder), so the ticket's checks run in the environment the proof did; a derived or external value is not one to write.
  const env = Object.fromEntries(Object.entries(recipe.env).flatMap(([name, spec]) => (spec.kind === "value" ? [[name, spec.value]] : spec.kind === "dummy" ? [[name, "dummy"]] : [])));
  const slug = (dir: string): string => (dir === "." ? "" : `${dir.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase()}_`);
  const at = (dir: string, run: string): string => (dir === "." ? run : `cd ${JSON.stringify(dir)} && ${run}`);
  const passed = built.filter((b) => b.ok);
  const multi = recipe.workspaces.length + passed.length > 1;
  for (const w of recipe.workspaces) {
    const prefix = multi ? slug(w.dir) : "";
    if (w.install) checks[`${prefix}install`] = { run: at(w.dir, w.install.run) };
    if (w.build) checks[`${prefix}build`] = { run: at(w.dir, w.build.run) };
    // A test step that found nothing to run exits non-zero on every revision (pytest's 5), so it is no check at all.
    if (w.test && !ranNothing.has(w.dir)) checks[`${prefix}test_unit`] = { run: at(w.dir, w.test.run), ...(w.test.report ? { report: { format: w.test.report.format, path: w.dir === "." ? w.test.report.path : `${w.dir}/${w.test.report.path}` } } : {}) };
  }
  if (Object.keys(env).length > 0) for (const check of Object.values(checks)) check.env = env;
  // Only the tests are required to certify: an install or a build that has gone green is a precondition, and each test check's own steps carry it.
  const redNames = new Set(recipe.workspaces.filter((w) => redBase.has(w.dir)).map((w) => `${multi ? slug(w.dir) : ""}test_unit`));
  const require = Object.keys(checks).filter((n) => n.endsWith("test_unit") && !redNames.has(n)).map((n) => `command.${n}`);
  // A service with no tests is checked by its build, which it proved, so a ticket touching only it still has a check to pass.
  for (const b of passed) {
    const name = `${multi ? slug(b.dir) : ""}build`;
    if (Object.hasOwn(checks, name)) continue;
    checks[name] = { run: at(b.dir, b.install ? `${b.install} && ${b.build}` : b.build) };
    require.push(`command.${name}`);
  }
  return { kind: "set_checks", checks, require };
}

// A line that is about reaching a host, and where in it the host is named.
const NETWORK_LINE = /\b(Get|Post|Head|dial|lookup|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ECONNRESET|resolve host|proxyconnect|Forbidden|403|connection refused|unable to access|fetch failed|request to|unable to load|service index|failed to restore|NU1301|could not transfer|connect timed out|SSL)\b/i;
const HOST_IN_URL = /https?:\/\/([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})(?::\d+)?[/"'\s:?]/g;
const HOST_AFTER = /(?:lookup|ENOTFOUND|resolve host:?|connect to|dial tcp:? lookup)\s+([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,})/g;

/** Hosts a failing step reached for and was refused: named in a network error, not a package registry the sandbox already allows. */
export function blockedHosts(output: string): string[] {
  const hosts = new Set<string>();
  for (const line of output.split("\n")) {
    if (!NETWORK_LINE.test(line)) continue;
    for (const re of [HOST_IN_URL, HOST_AFTER]) for (const m of line.matchAll(re)) hosts.add(m[1]!.toLowerCase());
  }
  const allowed = new Set(PACKAGE_REGISTRIES);
  return [...hosts].filter((h) => !allowed.has(h) && h !== "localhost" && !/^\d+(\.\d+){3}$/.test(h)).sort().slice(0, 6);
}

/** What a bootstrap found, as findings: each with its evidence and a fix. */
const capitalized = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

export function findingsFrom(result: BootstrapResult, ctx: FindingContext): Finding[] {
  const drafts: Draft[] = [];
  const { recipe, verdict, baseline } = result;

  // A project stopped for its static proof is answered by the extension's own findings.
  if (result.outcome === "unconverged" && result.stopped?.failure_mode !== "bootstrap.static_only" && result.stopped?.failure_mode !== "bootstrap.empty") {
    drafts.push({
      scope: "unconverged", kind: "unconverged", severity: "high",
      title: "The project could not be built and tested unattended",
      detail: `${result.stopped?.detail ?? "the loop did not converge"}. Certification is tiered until it does: checks that can run are certified, the rest are NOT_ASSESSED.`,
      // What was tried travels with the story, so whoever picks it up does not start from the failure alone.
      evidence: clip([...verdict.reasons, ...result.attempts.map((a) => `repair ${a.iteration}: ${a.ops.join("; ") || "no change"} -> ${a.result}`)]),
      fix: result.stopped?.failure_mode === "bootstrap.no_repair_agent"
        ? { type: "recipe_patch", detail: `${capitalized(ctx.noAgentStep ?? "choose an agent in Settings")}, then prove the environment again: the agent is asked, read-only, to repair the recipe. Or edit runner.environment by hand with what the failing steps need.`, auto_applicable: false }
        : { type: "recipe_patch", detail: "Edit runner.environment by hand with what the failing steps need, or fix the repository's own setup instructions, then run terafactory bootstrap again.", auto_applicable: false },
    });
  }
  for (const b of verdict.blockers) {
    drafts.push({
      scope: `external:${b.name}`, kind: "missing_external_input", severity: "high",
      title: `${b.name} is needed and only a person has it`,
      detail: b.why,
      evidence: [],
      fix: { type: "external_input", detail: b.name === "private_dependency_credentials" ? "Provide read access to the private registry or repository in the project's Connections, then run terafactory bootstrap again." : `Provide ${b.name} in the project's Connections (names only in the recipe), then run terafactory bootstrap again.`, auto_applicable: false },
    });
  }
  if (result.probe.execution === "container") {
    const named = verdict.broken.flatMap((s) => blockedHosts(s.output_tail));
    // The proxy's own log says what was refused even when no step's output did, and in a run that went green.
    const refused = result.probe.egress_refused ?? [];
    const hosts = [...new Set([...named, ...refused])].sort().slice(0, 6);
    if (hosts.length > 0) {
      drafts.push({
        scope: `egress:${hosts.join(",")}`, kind: "egress_blocked", severity: named.length > 0 ? "high" : "medium",
        title: `The sandbox could not reach ${hosts.join(", ")}`,
        detail: "An install or test step asked for a host outside the package registries the checks container is allowed to reach (a Go module redirected to its storage host, a private registry). Allowing a host is a policy change: anything the sandbox runs can then reach every address on it.",
        evidence: clip([...refused.map((h) => `refused by the sandbox's egress proxy: ${h}`), ...verdict.broken.flatMap((s) => s.output_tail.split("\n").filter((l) => NETWORK_LINE.test(l) && hosts.some((h) => l.includes(h))).slice(0, 2))]),
        fix: { type: "config_change", detail: `Add ${hosts.join(", ")} to runner.checks_container.egress on the policy branch.`, auto_applicable: true, change: { kind: "add_egress", hosts } },
      });
    }
  }
  for (const d of ctx.duplicatedChecks ?? []) {
    drafts.push({
      scope: `duplicate:${d.check}`, kind: "duplicated_check", severity: "medium",
      title: `${d.check} runs here again the CI job "${d.gate}", which is already required`,
      detail: `The CI job "${d.gate}" is a required gate, certified on its own check run of the exact commit. ${d.check} runs the same commands again in the sandbox: slower than the CI's runner, and ahead of the publish, so a ticket waits on it. It adds no evidence the CI's run does not give. Dropping it from the required gates certifies that job from the CI alone. A criterion that names a test of ${d.check} (${d.check}::<test name>) is then proven by the CI uploading its test report (certify.ci_reports) instead.`,
      evidence: [`required: ${d.gate}`, `required: ${d.check}`],
      fix: { type: "config_change", detail: `Take ${d.check} out of certify.required_gates; ${d.gate} is still required and is certified on the CI's run.`, auto_applicable: true, change: { kind: "drop_required_gates", gates: [d.check] } },
    });
  }
  for (const u of ctx.unrunnableRequired ?? []) {
    drafts.push({
      scope: `unrunnable:${u.gate}`, kind: "required_check_unrunnable", severity: "high",
      title: `${u.gate} is required but needs ${u.tools.join(", ")}, which the sandbox does not have`,
      detail: `Every ticket would wait on ${u.gate} and then be held, because the program it runs is not in the sandbox this project's tickets run in. A check that cannot run here certifies nothing; if it is also a CI job, the CI's own run of it still decides on the pull request.`,
      evidence: [`required: ${u.gate}`, `missing: ${u.tools.join(", ")}`],
      fix: { type: "config_change", detail: `Stop requiring ${u.gate} here (the CI's run, when it is a CI job, still gates the pull request), or add ${u.tools.join(", ")} to the project's environment.`, auto_applicable: true, change: { kind: "drop_required_gates", gates: [u.gate] } },
    });
  }
  // The whole suite ran in the repository's own CI: what it fails there is red before any change, and not the environment's.
  if (ctx.ci?.state === "read") {
    for (const f of ctx.ci.failing) {
      drafts.push({
        scope: `ci:${f.name}`, kind: "red_base", severity: "high",
        title: `${f.name} fails in your CI on the default branch`,
        detail: `The repository's own CI run at ${ctx.ci.commit.slice(0, 7)} ended ${f.conclusion} for this check. It is red before any change, so it is a defect in the project or its tests, not in the environment.${f.url ? ` ${f.url}` : ""}`,
        // The log's own lines go in whole (already redacted and bounded): a ticket that only points at a log is one an agent cannot act on.
        evidence: [...clip([...(f.summary ? [f.summary] : []), ...(f.url ? [f.url] : []), `commit ${ctx.ci.commit}`]), ...f.log_excerpt],
        fix: { type: "repo_change", detail: `Fix ${f.name} on the default branch, or consciously quarantine what it covers; raise it as a story.`, auto_applicable: false },
      });
    }
  }
  if (baseline) {
    // A workspace red on the base with no failing test named (it did not build, or its runner names none): one finding each,
    // with the step's own output and a criterion a ticket proves by running it, so a story raised from it can be built (ADR-097).
    const red = baseline.failing_tests.length > 0 ? [] : result.probe.workspaces.flatMap((w) => {
      const failed = w.steps.filter((s) => s.step === "test" && s.class === "tests_failed").at(-1);
      return failed ? [{ dir: w.dir, step: failed }] : [];
    });
    for (const { dir, step } of red) {
      const where = dir === "." ? "the project" : dir;
      drafts.push({
        scope: `red_base:${dir}`, kind: "red_base", severity: "medium", workspace: dir,
        title: `${where}'s tests fail on the default branch`,
        detail: `\`${step.run}\` fails in ${where} before any change (exit ${step.exit_code ?? "none"}). The environment works; it is recorded as the baseline, so a ticket is judged only on what it changes, but it is a defect in the project or its tests.`,
        evidence: clip(step.output_tail.split("\n").filter((l) => l.trim() !== "").slice(-MAX_EVIDENCE)),
        fix: { type: "repo_change", detail: `Make \`${step.run}\` pass in ${where} without changing what the code does for its callers, or consciously quarantine what fails; raise it as a story.`, auto_applicable: false },
        acceptance: `given the default branch, when \`${step.run}\` runs in ${where}, then it passes`,
      });
    }
    if (baseline.failing_tests.length > 0 || (result.outcome === "green_with_baseline" && red.length === 0)) {
      drafts.push({
        scope: "red_base", kind: "red_base", severity: baseline.failing_tests.length > 10 ? "high" : "medium",
        title: `${baseline.failing_tests.length > 0 ? baseline.failing_tests.length : "Some"} tests fail on the default branch`,
        detail: "The environment works; the project's own tests are red on its base. They are recorded as the baseline, so a ticket is judged only on what it changes, but each is a defect in the project or its tests.",
        evidence: clip(baseline.failing_tests),
        fix: { type: "repo_change", detail: "Fix, or consciously quarantine, each failing test on the default branch.", auto_applicable: false },
      });
    }
    if (baseline.flaky_tests.length > 0) {
      drafts.push({
        scope: "flaky", kind: "flaky_tests", severity: "medium",
        title: `${baseline.flaky_tests.length} tests gave different answers on the same commit`,
        detail: "Flaky tests make a green base unprovable and a ticket's check unreliable; they are never counted as the change's failures.",
        evidence: clip(baseline.flaky_tests),
        fix: { type: "repo_change", detail: "Make each deterministic (a fixed clock or seed, no shared state, no network), or quarantine it.", auto_applicable: false },
      });
    }
    if (!baseline.tests_ran) {
      drafts.push({
        scope: "no_tests", kind: "no_tests", severity: "high",
        title: "No test ran",
        detail: "The install and build work, but no test was found to run, so nothing can show that a change preserves behavior. Every criterion will be NOT_ASSESSED until tests exist.",
        evidence: [],
        fix: { type: "repo_change", detail: "Add tests for the project's main behavior; terafactory can write them as a story.", auto_applicable: false },
      });
    }
  }
  for (const w of recipe.workspaces) {
    if (!w.test && (w.install || w.build)) {
      drafts.push({
        scope: `no_test_command:${w.dir}`, kind: "no_test_command", severity: "medium", workspace: w.dir,
        title: `No command is known to test ${w.dir === "." ? "the project" : w.dir}`,
        detail: "It installs or builds, but nothing says how to run its tests, so it contributes no proof.",
        evidence: [],
        fix: { type: "recipe_patch", detail: `Add a test command for ${w.dir} to the recipe (set_command test), or document it in the README so the repair agent can find it.`, auto_applicable: false },
      });
    }
    const wsProbe = result.probe.workspaces.find((p) => p.dir === w.dir);
    const tested = wsProbe?.steps.some((s) => s.step === "test" && (s.class === "pass" || s.class === "tests_failed"));
    // A runner detected in a folder below the workspace covers it: the project's CI job is the root, its package is `frontend/`.
    const covered = ctx.detectedHoldout.has(w.dir) || [...ctx.detectedHoldout].some((d) => w.dir === "." || d.startsWith(`${w.dir}/`));
    if (tested && !w.holdout && !covered) {
      drafts.push({
        scope: `no_holdout_runner:${w.dir}`, kind: "no_holdout_runner", severity: "medium", workspace: w.dir,
        title: `Changes to ${w.dir === "." ? "the project" : w.dir} cannot be independently inspected`,
        detail: `No runner is known for the hidden tests the inspector writes for this stack (${w.stack}), so its tickets are certified on the project's own checks alone and labelled self-certified.`,
        evidence: [],
        fix: { type: "recipe_patch", detail: "Run terafactory bootstrap with an agent: it derives a holdout runner and proves it with an existing test before storing it.", auto_applicable: false },
      });
    }
  }
  // A detected runner whose canary, written under holdout/ and run as the inspection runs it, did not pass.
  for (const p of result.probe.workspaces) {
    for (const s of p.steps.filter((x) => x.step === "holdout_canary" && x.runner !== undefined && x.class !== "pass" && x.class !== "skipped")) {
      drafts.push({
        scope: `canary_failed:${p.dir}:${s.runner}`, kind: "no_holdout_runner", severity: "high", workspace: p.dir,
        title: `The inspector's tests cannot run in ${p.dir === "." ? "the project" : p.dir}: a test written under holdout/ was not collected by ${s.runner}`,
        detail: `A one-line test placed where the inspector writes its files did not run through \`${s.run.slice(0, 160)}\`, so every ticket's independent inspection would fail or read as unmet.`,
        evidence: clip(s.output_tail.split("\n").filter((l) => l.trim() !== "").slice(-MAX_EVIDENCE)),
        fix: { type: "repo_change", detail: `Make ${s.runner} collect files under holdout/ (for vitest, add it to test.include), or declare how holdout files run under factory.stations.inspector.test_commands.`, auto_applicable: false },
      });
    }
  }
  for (const d of result.unverified_holdouts) {
    drafts.push({
      scope: `unverified_holdout:${d}`, kind: "no_holdout_runner", severity: "medium", workspace: d,
      title: `A holdout runner for ${d === "." ? "the project" : d} was proposed but did not run an existing test`,
      detail: "It was left out of the recipe: a runner is trusted only after a canary passes through it.",
      evidence: [],
      fix: { type: "recipe_patch", detail: "Set holdout.run and a canary test by hand in runner.environment, then run terafactory bootstrap again.", auto_applicable: false },
    });
  }
  for (const u of ctx.unsupported ?? []) {
    const where = u.dirs.map((d) => (d === "." ? "the repository's root" : d)).join(", ");
    drafts.push({
      scope: `unsupported:${u.stack}`, kind: "stack_unsupported", severity: "medium",
      title: `terafactory cannot build or test ${u.stack} here yet`,
      detail: `${u.stack} was found in ${where}. No sandbox terafactory runs carries its toolchain, so a ticket's checks and hidden tests in it cannot run: such a ticket is held as the machine's, never as a fault of its change. The other stacks of the repository are proven and checked as usual.`,
      evidence: u.dirs.map((d) => `${u.stack} in ${d}`),
      fix: { type: "external_input", detail: `Review and merge changes to ${u.stack} code yourself until terafactory supports ${u.stack}.`, auto_applicable: false },
    });
  }
  for (const b of result.built.filter((x) => !x.ok)) {
    drafts.push({
      scope: `uncovered:${b.dir}`, kind: "uncovered_workspace", severity: "low", workspace: b.dir,
      title: `${b.dir} has no tests, and its build fails here`,
      detail: `\`${b.build}\` did not pass in ${b.dir}, so it is no check: a ticket touching only ${b.dir} is certified on its hidden tests alone. A build that needs generated code or a private registry fails here though the project is fine; the rest of the proof does not depend on it.`,
      evidence: clip(b.tail.split("\n").filter((l) => l.trim() !== "").slice(-MAX_EVIDENCE)),
      fix: { type: "recipe_patch", detail: `Make \`${b.build}\` pass in ${b.dir} in a clean checkout, or add a test command for it to the recipe.`, auto_applicable: false },
    });
  }
  for (const dir of result.seeded.uncovered) {
    drafts.push({
      scope: `uncovered:${dir}`, kind: "uncovered_workspace", severity: "low", workspace: dir,
      title: `${dir} installs but has no test or build`,
      detail: "It was left out of the probe: running its install proves nothing about the project.",
      evidence: [],
      fix: { type: "recipe_patch", detail: `If ${dir} is part of the product, add a test command for it to the recipe.`, auto_applicable: false },
    });
  }
  if (result.probe.execution === "host" && ctx.host) drafts.push(...toolchainDrafts(recipe, ctx.host));
  const unpinned = [...new Set(recipe.workspaces.map((w) => w.stack))].filter((s) => ["javascript", "typescript", "python", "go", "rust", "ruby", "java", "dotnet"].includes(s)).filter((s) => {
    const name = s === "javascript" || s === "typescript" ? "node" : s;
    return !recipe.toolchains.some((t) => t.name === name);
  });
  if (unpinned.length > 0) {
    drafts.push({
      scope: `unpinned:${unpinned.sort().join(",")}`, kind: "unpinned_toolchain", severity: "low",
      title: `No version is stated for ${unpinned.join(", ")}`,
      detail: "Without a stated version the sandbox uses whatever its image carries, so a project can pass here and fail on a developer's machine.",
      evidence: [],
      fix: { type: "repo_change", detail: "State it where the stack expects: .nvmrc or engines for node, .python-version or requires-python for python, go.mod, rust-toolchain, global.json.", auto_applicable: false },
    });
  }
  const skipped = ctx.ciSkipped ?? [];
  if (skipped.length > 0) {
    // One finding for all of them: a project with a dozen deploy, e2e and secret-using jobs has one thing to know, not a dozen.
    drafts.push({
      scope: "ci_jobs_not_reproducible", kind: "ci_job_not_reproducible", severity: "low",
      title: `${skipped.length} CI job${skipped.length === 1 ? "" : "s"} cannot be reproduced here`,
      detail: "They use secrets, a container, another OS, or deploy or drive a browser. On GitHub each still gates through the pull request's own CI run; locally none is a check.",
      evidence: clip(skipped.map((j) => `${j.job}: ${j.reason}`)),
      fix: { type: "external_input", detail: "Nothing to do unless one should also be a local check; add it in Settings if it can run here.", auto_applicable: false },
    });
  }
  const consistency = ctx.ciCoverage ? ciConsistencyDraft(ctx.ciCoverage) : null;
  if (consistency) drafts.push(consistency);
  if (ctx.ciProposal) drafts.push(ciProposalDraft(ctx.ciProposal.proposal, ctx.ciProposal.uploaded));
  if (ctx.configChecks.length === 0 && recipe.workspaces.some((w) => w.test) && (result.outcome === "green" || result.outcome === "green_with_baseline")) {
    const redBase = new Set(result.probe.workspaces.filter((w) => w.steps.some((s) => s.step === "test" && s.class === "tests_failed")).map((w) => w.dir));
    const ranNothing = new Set(result.probe.workspaces.filter((w) => w.steps.some((s) => s.step === "test" && s.class === "no_tests")).map((w) => w.dir));
    const change = checksFromRecipe(recipe, redBase, result.built, ranNothing);
    const notRequired = [...redBase].filter((d) => recipe.workspaces.some((w) => w.dir === d && w.test));
    drafts.push({
      scope: "no_checks", kind: "no_checks", severity: "high",
      title: "The project has no checks, but its tests were proven to run",
      detail: `Tickets are certified on checks. The commands this bootstrap proved (${Object.keys(change.checks).join(", ")}) can be the project's checks, required to certify.${notRequired.length > 0 ? ` The tests of ${notRequired.join(", ")} fail on the default branch, so they are kept as checks but not required until they pass.` : ""}`,
      evidence: clip(Object.entries(change.checks).map(([n, c]) => `${n}: ${c.run.split("\n")[0]}`)),
      fix: { type: "config_change", detail: "Write the proven commands as project.commands, require the test check to certify and set project.languages to what the repository shows, through a policy-branch pull request.", auto_applicable: true, change },
    });
  }

  const security = ctx.security;
  if (security && security.sast === "none" && security.secrets === "none" && security.deps === "none" && recipe.workspaces.length > 0) {
    const change = scannersFor(recipe);
    const words: Readonly<Record<string, string>> = { sast: "code scanning (Bandit, eslint-plugin-security, Opengrep)", secrets: "secret scanning (Gitleaks)", deps: "dependency scanning (Trivy)" };
    drafts.push({
      scope: "no_scanners", kind: "no_scanners", severity: "medium",
      title: "No change is scanned for security flaws",
      detail: `No security scanner is chosen, so a change can bring in a hard-coded secret, an injectable query or a vulnerable package and still be certified. For this repository: ${Object.keys(change.scanners).map((k) => words[k]).join(", ")}, each required to certify.`,
      evidence: clip([...new Set(recipe.workspaces.map((w) => `${w.dir}: ${w.stack}`))]),
      fix: { type: "config_change", detail: "Choose these scanners and require them, as Settings > Security does.", auto_applicable: true, change },
    });
  }
  if (ctx.extension !== undefined) drafts.push(...(extensions.setup()?.drafts?.(ctx.extension) ?? []));
  return asFindings(drafts, ctx.now);
}

const PROGRAM_WORDS: Readonly<Record<string, string>> = { mvn: "Maven (mvn)", gradle: "Gradle", bundle: "Bundler (bundle)", gem: "RubyGems (gem)", composer: "Composer", cargo: "Cargo", pnpm: "pnpm", yarn: "Yarn" };
const RUNTIME_WORDS: Readonly<Record<string, string>> = { node: "Node.js", python: "Python", go: "Go", java: "the JDK", ruby: "Ruby", dotnet: ".NET", rust: "Rust", php: "PHP" };

/**
 * Findings for a proof that ran on this machine: a runtime older than the
 * project states (or missing), and programs its commands call that are not
 * installed. The fix is the machine's, said as such: install it, or use a
 * sandbox, where a package or an image would have been the answer.
 */
export function toolchainDrafts(recipe: Recipe, host: HostToolchain): Draft[] {
  const drafts: Draft[] = [];
  const sandbox = "or run the checks in a sandbox (runner.checks_container), where the image carries it";
  for (const t of recipe.toolchains) {
    const have = host.runtimes[t.name];
    if (have === undefined) continue;
    const name = RUNTIME_WORDS[t.name] ?? t.name;
    const where = t.source ? ` (${t.source})` : "";
    if (have === null) {
      drafts.push({
        scope: `toolchain:${t.name}`, kind: "toolchain_mismatch", severity: "high",
        title: `${name} ${t.version} is not installed on this machine`,
        detail: `The project states ${name} ${t.version}${where}; this proof ran on the machine itself and found no ${name}. A failure here is the machine's, not the project's.`,
        evidence: [`stated: ${name} ${t.version}${where}`, `installed: none`],
        fix: { type: "external_input", detail: `Install ${name} ${t.version} on this machine (a version manager such as nvm, pyenv, rbenv or sdkman does it without touching the system's), ${sandbox}.`, auto_applicable: false },
      });
      continue;
    }
    const verdict = compareVersions(t.name, have, t);
    if (verdict === "ok") continue;
    drafts.push({
      scope: `toolchain:${t.name}`, kind: "toolchain_mismatch", severity: verdict === "older" ? "medium" : "low",
      title: `This machine has ${name} ${have}, and the project states ${t.version}`,
      detail: `${verdict === "older" ? `${name} ${have} is older than the ${t.version} the project states${where}, so its build or tests can fail here for that reason alone.` : `The project pins ${name} ${t.version}${where} and this machine runs ${have}; a result here may differ from the one the project was written on.`}`,
      evidence: [`stated: ${name} ${t.version}${where}`, `installed: ${name} ${have}`],
      fix: { type: "external_input", detail: `Install ${name} ${t.version} on this machine and put it first on PATH, ${sandbox}.`, auto_applicable: false },
    });
  }
  if (host.missing.length > 0) {
    const named = host.missing.map((m) => PROGRAM_WORDS[m] ?? m).join(", ");
    drafts.push({
      scope: `toolchain:missing:${[...host.missing].sort().join(",")}`, kind: "toolchain_mismatch", severity: "high",
      title: `${named} ${host.missing.length === 1 ? "is" : "are"} not installed on this machine`,
      detail: `The project's commands call ${named}, which this machine does not have, and this proof ran on the machine itself. Nothing the proof ran could use it, so its result says nothing about the project.`,
      evidence: host.missing.map((m) => `not found: ${m}`),
      fix: { type: "external_input", detail: `Install ${named} on this machine, ${sandbox}.`, auto_applicable: false },
    });
  }
  return drafts;
}

// How each kind of check is said in a finding.
const KIND_WORDS: Readonly<Record<CheckKind, string>> = { build: "build", type_check: "type check", lint: "lint", test: "tests" };

/**
 * One finding when the repository defines more than one CI system, or its CI
 * leaves out a check its manifests declare: which system runs
 * what, and what none of them runs, so the inconsistency can be raised as a
 * story. A repository with one CI that runs what it declares has none.
 */
export function ciConsistencyDraft(cov: CiCoverage): Draft | null {
  if (cov.systems.length === 0) return null;
  const gaps = ciGaps(cov);
  const several = cov.systems.length > 1;
  if (!several && gaps.length === 0) return null;
  // A system of many files, as GitHub Actions often is, is named by its first two and how many more.
  const filesOf = (f: readonly string[]): string => (f.length > 3 ? `${f.slice(0, 2).join(", ")} and ${f.length - 2} more` : f.join(", "));
  const listed = cov.systems.map((x) => `${x.system} (${filesOf(x.files)}): ${x.kinds === null ? "its steps are not read here" : x.kinds.length > 0 ? `runs ${x.kinds.map((k) => KIND_WORDS[k]).join(", ")}` : "runs no build, type check, lint or tests"}`);
  return {
    scope: `ci_inconsistent:${cov.systems.map((x) => x.system).sort().join(",")}`, kind: "ci_inconsistent", severity: gaps.length > 0 ? "medium" : "low",
    title: several ? `${cov.systems.length} CI systems are defined${gaps.length > 0 ? ", and they check different things" : ""}` : "Your CI leaves out a check the project declares",
    detail: `${several ? `This repository defines ${cov.systems.map((x) => x.system).join(", ")}. ` : ""}${gaps.length > 0 ? "A change can pass one and fail another, or pass CI without the check the project declares. " : "Each must be kept in step with the others by hand. "}Make them run the same checks, or retire the ones no longer used.`,
    evidence: clip([...listed, ...gaps]),
    fix: { type: "repo_change", detail: "Raise it as a story: make each CI run the project's build, type check, lint and tests, or remove a CI no longer used.", auto_applicable: false },
  };
}

function asFindings(drafts: readonly Draft[], at: Date): Finding[] {
  const now = at.toISOString();
  return drafts.map(({ scope, ...d }) => {
    const fingerprint = fingerprintOf(d.kind, scope);
    return { ...d, id: idOf(fingerprint), fingerprint, status: "open" as const, first_seen: now, last_seen: now };
  });
}

/**
 * The CI change setup proposed (ADR-090 D6): first, the pull request a
 * person may open; once the default branch's CI uploads the reports, the
 * settings that read them. Each is its own finding, so opening the pull
 * request resolves the first only when the second takes its place.
 */
function ciProposalDraft(proposal: CiProposal, uploaded: boolean): Draft {
  const gates = Object.keys(proposal.reports);
  const files = Object.keys(proposal.edits);
  return uploaded
    ? {
      scope: "ci_report_upload:read", kind: "ci_report_upload", severity: "medium",
      title: "Your CI uploads its test reports: read them when certifying",
      detail: `The default branch's CI now uploads the per-test report of ${gates.join(", ")}. Reading it lets each acceptance criterion be certified by the test it names, on the CI's own run.`,
      evidence: clip(Object.entries(proposal.reports).map(([g, r]) => `${g}: ${r.format}, artifact ${r.artifact}`)),
      fix: { type: "config_change", detail: "Read these reports in certification (certify.ci_reports). It applies to the next ticket.", auto_applicable: true, change: { kind: "set_ci_reports", reports: proposal.reports } },
    }
    : {
      scope: "ci_report_upload:pr", kind: "ci_report_upload", severity: "medium",
      title: "Your CI could upload its test reports for certification",
      detail: `A criterion that names a test is certified from that test's own result. ${gates.join(", ")} can upload a per-test report with one added step in ${files.join(", ")}; terafactory does not change your repository by itself, so it is offered here. Until the change is merged, a criterion naming a test is not certified on the CI.`,
      evidence: clip(files.map((f) => `${f}: an upload step after the test step`)),
      fix: { type: "repo_change", detail: "Open the change as a pull request for you to review and merge. Once it is on the default branch, the next environment proof offers to read the reports.", auto_applicable: true, change: { kind: "open_ci_pull_request", edits: proposal.edits } },
    };
}

/** The proposal's finding as setup raises it, before any bootstrap has run: kept beside the others, never twice. */
export function seedCiProposalFinding(root: string, proposal: CiProposal, now: Date): void {
  const [finding] = asFindings([ciProposalDraft(proposal, false)], now);
  const kept = readFindings(root).findings;
  if (kept.some((f) => f.fingerprint === finding!.fingerprint)) return;
  writeFindings(root, { schema_version: FINDINGS_SCHEMA_VERSION, findings: [...kept, finding!] });
}

const findingsPath = (root: string): string => join(runtimeDir(root), "bootstrap", FINDINGS_FILE);

export function readFindings(root: string): FindingsFile {
  const path = findingsPath(root);
  if (!existsSync(path)) return { schema_version: FINDINGS_SCHEMA_VERSION, findings: [] };
  try {
    const f = JSON.parse(readFileSync(path, "utf8")) as FindingsFile;
    return f.schema_version === FINDINGS_SCHEMA_VERSION ? f : { schema_version: FINDINGS_SCHEMA_VERSION, findings: [] };
  } catch {
    return { schema_version: FINDINGS_SCHEMA_VERSION, findings: [] };
  }
}

export function writeFindings(root: string, file: FindingsFile): void {
  mkdirSync(join(runtimeDir(root), "bootstrap"), { recursive: true });
  atomicWriteFileSync(findingsPath(root), `${JSON.stringify(file, null, 2)}\n`);
}

/**
 * The kept findings merged with a new run's: a finding seen before keeps its
 * status, ticket and first sight and gains this run's evidence; a new one is
 * open; one no longer seen that was open becomes resolved. Never raises or
 * applies anything: the same input gives the same file.
 */
// Findings a gate raises as it runs, never a bootstrap: a bootstrap's merge leaves them as they are.
const raisedByGates = (): ReadonlySet<string> => extensions.setup()?.raisedByGates ?? new Set<string>();

/** Raises a gate's finding once: seen again, it keeps its status, ticket and first sight and takes the newer detail. */
export function raiseGateFinding(root: string, draft: Draft, now: Date): Finding {
  const [fresh] = asFindings([{ ...draft, evidence: clip(draft.evidence) }], now);
  const kept = readFindings(root).findings;
  const was = kept.find((f) => f.fingerprint === fresh!.fingerprint);
  const finding: Finding = was ? { ...fresh!, status: was.status === "resolved" ? "open" : was.status, first_seen: was.first_seen, ...(was.ticket ? { ticket: was.ticket } : {}), ...(was.dismissed ? { dismissed: was.dismissed } : {}) } : fresh!;
  writeFindings(root, { schema_version: FINDINGS_SCHEMA_VERSION, findings: [...kept.filter((f) => f.fingerprint !== finding.fingerprint), finding] });
  return finding;
}

export function mergeFindings(kept: readonly Finding[], seen: readonly Finding[]): Finding[] {
  const byFp = new Map(kept.map((f) => [f.fingerprint, f]));
  const out: Finding[] = [];
  for (const f of seen) {
    const was = byFp.get(f.fingerprint);
    byFp.delete(f.fingerprint);
    // A dismissed or applied finding that is seen again is still that: only a resolved one reopens.
    out.push(was ? { ...f, status: was.status === "resolved" ? "open" : was.status, first_seen: was.first_seen, ...(was.ticket ? { ticket: was.ticket } : {}), ...(was.pull_request ? { pull_request: was.pull_request } : {}), ...(was.dismissed ? { dismissed: was.dismissed } : {}) } : f);
  }
  for (const f of byFp.values()) out.push(f.status === "open" && !raisedByGates().has(f.kind) ? { ...f, status: "resolved" } : f);
  return out.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] || a.id.localeCompare(b.id));
}
