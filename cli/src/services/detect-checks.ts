// The checks a repository already runs, read from the repository itself
// (ADR-066 D2): each CI job that runs on a pull request into the
// default branch becomes one check named after the job, running the job's
// own `run` steps in order, each in its folder, with the job's plain
// environment. Nothing is classified by tool, so any stack is read the same
// way. A job this machine cannot reproduce is listed with the reason
// instead: an action other than checkout, a toolchain setup, a cache or an
// upload; a secret or a workflow expression it cannot resolve; a container,
// another OS or another shell; a deploy, release, merge or end-to-end job.
// A change under test has changed the code, so a step that only decides
// which later steps run is left out and those steps run; the pull request's
// own facts (its base, its event) are known. Steps that install the CI
// machine's own tools are left to this machine, as setup-* actions are. The job's services are what its check
// needs running. The step that runs the unit tests also writes a
// per-test report when its runner is vitest, jest, node --test or pytest
// (ADR-066 D5). With no CI job to use, the scripts of the
// package.json at the root or in its one app folder. Nothing is invented.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { pullRequestPathFilter } from "../evidence/ci-path-filter.ts";

import { stepsScript, type CheckNeed, type CheckReport, type CheckStep, type ProjectCheck } from "../config/config-loader.ts";
import { NARROW_FILES } from "../evidence/command-gate.ts";
import { relatedTests, type RelatedTestRunner } from "./repo-survey.ts";
import { azurePipelines, gitlabCi, type PipelineJob } from "./ci-pipelines.ts";

export interface SkippedJob {
  readonly file: string;
  readonly job: string;
  /** Why this machine cannot run it as a check, in words. */
  readonly reason: string;
}

export interface DetectedChecks {
  /** Named checks in the order the CI lists them. */
  readonly checks: Readonly<Record<string, ProjectCheck>>;
  /** CI jobs that are not a check here, and why. */
  readonly skipped: readonly SkippedJob[];
  /** CI steps that install the CI machine's own tools, left to this machine (pip install poetry, apt-get). */
  readonly toolchain: readonly string[];
  /** CI jobs that merge their own pull requests: terafactory's would merge without a person (ADR-066 D7). */
  readonly merges_itself: readonly SkippedJob[];
  /** The jobs of the pull request CI a change can be certified on, as the host names their check runs (ADR-066 D7). */
  readonly ci_jobs: readonly CiJob[];
  /** Where the checks came from, in words: the workflow files or the package.json. */
  readonly source: string | null;
  /** The images the CI's setup actions name (setup-python 3.12 is python:3.12-slim), for checks run in a container (R2). */
  readonly toolchain_images?: readonly string[];
}

/** A pull request CI job whose check run can be a required gate; its unit test step, when a per-test report can be added to it. */
export interface CiJob {
  readonly file: string;
  readonly job: string;
  /** The check run's name on the host: the job's `name`, else its id. */
  readonly gate: string;
  readonly report?: {
    /** The test step's `run` as the workflow has it, and as it runs with the report added. */
    readonly original: string;
    readonly run: string;
    readonly format: CheckReport["format"];
    /** Where the report is written, from the repository root. */
    readonly path: string;
  };
}

interface Step {
  /** The CI step's name, or its first command line. */
  readonly name: string;
  /** Prepares the machine (an install): its failure is the environment's (ADR-066 D9). */
  readonly setup: boolean;
  readonly run: string;
  readonly dir: string;
  /** The step's own environment as export lines, set only while it runs. */
  readonly env?: readonly string[];
}

// A step that prepares the machine rather than checks the change: named so, or a package manager's install (ADR-066 D9).
const SETUP_STEP_NAME = /\b(install|dependenc|bootstrap|restore|set ?up)/i;
const SETUP_STEP_RUN = /^(npm (ci|install)|pnpm (i|install)|yarn( install)?|bun install|pip3? install|python3? -m pip install|poetry install|uv sync|pipenv (install|sync)|bundle install|go mod download|cargo fetch|composer install)\b/;
// The image a CI setup action's version stands for, when checks run in a container (R2); versions only digits and dots.
const TOOLCHAIN_IMAGES: readonly { readonly action: RegExp; readonly input: string; readonly image: (version: string) => string }[] = [
  { action: /^actions\/setup-python@/, input: "python-version", image: (v) => `python:${v}-slim` },
  { action: /^actions\/setup-node@/, input: "node-version", image: (v) => `node:${v}-slim` },
  { action: /^actions\/setup-go@/, input: "go-version", image: (v) => `golang:${v}` },
];
const TOOL_VERSION = /^\d+(\.\d+){0,2}$/;
// A Gemfile's gems, kept in the checkout: the sandbox's user may not write the system's gem folder.
export const RUBY_INSTALL = 'bundle config set --local path "${BUNDLE_PATH:-vendor/bundle}" && bundle install --jobs 4 --retry 2';
// ruby/setup-ruby installs the project's gems itself when bundler-cache is on: the job's install step, which a check here runs as one.
const SETUP_RUBY = /^ruby\/setup-ruby@/;

/** The image a setup action stands for, or undefined. */
function toolchainImage(step: Doc): string | undefined {
  const known = TOOLCHAIN_IMAGES.find((t) => t.action.test(String(step["uses"] ?? "")));
  const version = String(((step["with"] ?? {}) as Record<string, unknown>)[known?.input ?? ""] ?? "").replace(/^['"]|['"]$/g, "").trim();
  return known && TOOL_VERSION.test(version) ? known.image(version) : undefined;
}

// A step's name as the check records it; the schema's bound.
const STEP_NAME_MAX = 200;

// A job named for these ships or merges: never a check of one change, on this machine or the CI's.
const SHIPPING_JOB = /deploy|release|publish|merge|pages/i;
// A job named for these ships, merges or drives a browser: not a check of one change.
const NOT_A_CHECK_JOB = /deploy|release|publish|merge|e2e|end-to-end|playwright|cypress|smoke|pages/i;
// Actions a check does not need here: the checkout is the worktree, the toolchain is this machine's, caches and uploads change nothing.
const NEEDLESS_ACTION = /^(actions\/(checkout|cache|upload-artifact)|codecov\/codecov-action)@|^[\w.-]+\/(setup-[\w-]+|action-setup|install-poetry|rust-toolchain|toolchain)@/;
// A step that merges the pull request it runs on: `gh pr merge`, or an auto-merge action.
const SELF_MERGE = /\bgh\s+pr\s+merge\b|auto-?merge|enable-pull-request-automerge/i;
// The environment variable names a check can export.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The names a check can have (agentic.config.schema.yaml project.commands propertyNames).
const CHECK_NAME_MAX = 63;
// The report file each runner writes, beside the command.
const JUNIT_FILE = "test-results.xml";
const JSON_FILE = "test-results.json";
const GO_TEST_FILE = "test-results.txt";
// A step that installs the CI machine's own tools, not the project's: this machine has its own (like a setup-* action).
const TOOLCHAIN_STEP = /^(sudo\s|apt(-get)?\s|brew\s|choco\s|corepack\s|pipx\s|rustup\s|npm\s+(i|install)\s+(-g|--global)\b|(python3?\s+-m\s+)?pip3?\s+install\s+(?!(.*\s)?(-r|-e|--editable|--requirement|\.|\.\[[^\]]*\])(\s|$))(?!.*requirements)[\w.=<>~\[\], -]+$)/;
const MAX_PORT = 65_535;

const within = (dir: string): string => (dir === "." || dir === "" ? "." : dir.replace(/^\.\//, "").replace(/\/$/, ""));
const inDir = (dir: string, command: string): string => (dir === "." ? command : `cd ${dir} && ${command}`);
const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
const hasExpression = (value: unknown): boolean => JSON.stringify(value ?? "").includes("${{");
// A step condition made only of step outputs, status functions and literals: for a change under test, it holds.
const CHANGE_CONDITION = /^(\s|\(|\)|!|&&|\|\||[=!]=|success\(\)|always\(\)|!cancelled\(\)|steps\.[\w-]+\.(outputs\.[\w-]+|outcome|conclusion)|'[^']*'|true|false|\d+)*$/;
// A step that runs only when something failed or was cancelled never runs for a passing change.
const FAILURE_CONDITION = /(^|[^!])\b(failure|cancelled)\(\)/;

type Doc = Record<string, unknown>;

/** Whether `branch` matches a workflow branch pattern (`*` within a segment, `**` across). */
function branchMatches(pattern: string, branch: string): boolean {
  const re = pattern.split("**").map((part) => part.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
  return new RegExp(`^${re}$`).test(branch);
}

/** Whether the workflow runs on `event` into `base` (any branch when `base` is unknown). */
function triggeredBy(doc: Doc, event: "pull_request" | "push", base: string | undefined): boolean {
  const on = doc["on"];
  if (on === event) return true;
  if (Array.isArray(on)) return on.includes(event);
  if (on === null || typeof on !== "object" || !(event in on)) return false;
  const filter = (on as Record<string, unknown>)[event] as { branches?: unknown; "branches-ignore"?: unknown } | null;
  if (!base || !filter) return true;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  if (filter.branches !== undefined) return list(filter.branches).some((p) => branchMatches(p, base));
  return !list(filter["branches-ignore"]).some((p) => branchMatches(p, base));
}

function workflows(root: string): { readonly file: string; readonly doc: Doc }[] {
  const dir = join(root, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().flatMap((file) => {
    try {
      const doc = parseYaml(readFileSync(join(dir, file), "utf8")) as unknown;
      return doc !== null && typeof doc === "object" ? [{ file, doc: doc as Doc }] : [];
    } catch {
      // A workflow this cannot read shows nothing; the others still count.
      return [];
    }
  });
}

/** A check name from a job id: lowercase, the characters a gate id carries. */
function checkName(job: string): string {
  return job.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, CHECK_NAME_MAX) || "check";
}

/**
 * The required local checks that re-run a CI job whose own check run is also
 * required: the same commands, again, in the sandbox, which the
 * CI's check run of the exact commit already certifies, slower and ahead of
 * the publish. Empty when a job's gate or its local check is not required.
 */
export function duplicatedLocalChecks(detected: Pick<DetectedChecks, "checks" | "ci_jobs">, required: readonly string[]): { readonly check: string; readonly gate: string; readonly job: string }[] {
  const out: { check: string; gate: string; job: string }[] = [];
  for (const j of detected.ci_jobs) {
    const name = checkName(j.job);
    if (required.includes(j.gate) && detected.checks[name] !== undefined && required.includes(`command.${name}`)) out.push({ check: `command.${name}`, gate: j.gate, job: j.job });
  }
  return out;
}

/**
 * The detected checks whose CI job is already a required gate, by check name,
 * with that gate: adding such a check as a required one would be the
 * duplicate duplicatedLocalChecks finds afterwards. Settings adds it as a
 * pre-check, not a required gate.
 */
export function coveredByRequiredJob(detected: Pick<DetectedChecks, "checks" | "ci_jobs">, required: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const j of detected.ci_jobs) {
    const name = checkName(j.job);
    if (required.includes(j.gate) && detected.checks[name] !== undefined) out[name] = j.gate;
  }
  return out;
}

// The image names the config schema accepts for a need (agentic.config.schema.yaml).
const SERVICE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;

/** The port a service is published on, as CI maps it (`[ip:]host:container[/tcp]` or `port`), or undefined. */
function hostPort(mapping: unknown): number | undefined {
  const parts = String(mapping).replace(/\/(tcp|udp)$/, "").split(":");
  const n = Number(parts.length === 3 ? parts[1] : parts[0]);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PORT ? n : undefined;
}

/** The port inside the container a CI port mapping publishes (its last part), or undefined. */
function containerPort(mapping: unknown): number | undefined {
  const n = Number(String(mapping).replace(/\/(tcp|udp)$/, "").split(":").at(-1));
  return Number.isInteger(n) && n >= 1 && n <= MAX_PORT ? n : undefined;
}

/** A service's environment when every value is plain; anything the CI resolves at run time leaves it out. */
function plainServiceEnv(env: unknown): Record<string, string> | undefined {
  if (env === null || typeof env !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (!ENV_NAME.test(k) || (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") || hasExpression(String(v))) return undefined;
    out[k] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The job's services as what its check needs running: each one CI publishes
 * on a port, with the image, container port and plain environment
 * terafactory starts it from when it does not answer (AC2).
 */
function servicesAsNeeds(job: Doc): CheckNeed[] {
  const services = (job["services"] ?? {}) as Record<string, { ports?: unknown; image?: unknown; env?: unknown } | null>;
  return Object.entries(services).flatMap(([name, service]) => {
    const mapping = (Array.isArray(service?.ports) ? service!.ports : []).find((m) => hostPort(m) !== undefined);
    if (mapping === undefined) return [];
    const image = typeof service?.image === "string" && !hasExpression(service.image) && SERVICE_IMAGE.test(service.image) ? service.image : undefined;
    const env = image ? plainServiceEnv(service?.env) : undefined;
    const inner = containerPort(mapping);
    return [{ name, host: "localhost", port: hostPort(mapping)!, ...(image ? { image, ...(inner ? { container_port: inner } : {}), ...(env ? { env } : {}) } : {}) }];
  });
}

const defaultDir = (o: unknown): string | undefined => (o as { defaults?: { run?: { "working-directory"?: unknown } } } | undefined)?.defaults?.run?.["working-directory"] as string | undefined;

/** The workflow expressions a pull request into `base` answers, resolved; any other is left for the caller to refuse. */
function resolveKnown(text: string, base: string | undefined): string {
  return text
    .replace(/\$\{\{\s*github\.event_name\s*\}\}/g, "pull_request")
    .replace(/\$\{\{\s*github\.base_ref(\s*\|\|\s*'([^']*)')?\s*\}\}/g, (m, _or, fallback: string | undefined) => base ?? fallback ?? m);
}

/** The step ids later steps' conditions read: steps that decide what runs. */
function deciders(steps: readonly Doc[]): Set<string> {
  const ids = new Set<string>();
  for (const s of steps) for (const m of String(s["if"] ?? "").matchAll(/steps\.([\w-]+)\./g)) ids.add(m[1]!);
  return ids;
}

/** Why the job cannot be a check here, or its steps and environment when it can. */
function readJob(id: string, job: Doc, doc: Doc, base: string | undefined): { readonly reason: string } | { readonly steps: Step[]; readonly env: Record<string, string>; readonly toolchain: string[]; readonly images: string[] } {
  const name = `${id} ${typeof job["name"] === "string" ? job["name"] : ""}`;
  if (NOT_A_CHECK_JOB.test(name)) return { reason: "a deploy, release, merge or end-to-end job, not a check of one change" };
  if (/\$\{\{\s*secrets\./.test(JSON.stringify({ job, env: doc["env"] }))) return { reason: "it uses secrets" };
  if (job["container"] !== undefined) return { reason: "it runs in a container" };
  if (/windows|macos/i.test(JSON.stringify(job["runs-on"] ?? ""))) return { reason: `it runs on ${JSON.stringify(job["runs-on"])}` };
  if (job["if"] !== undefined) return { reason: "it runs only when a condition holds" };
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...(doc["env"] as Record<string, unknown> | undefined), ...(job["env"] as Record<string, unknown> | undefined) })) {
    const value = resolveKnown(String(v ?? ""), base);
    if (!ENV_NAME.test(k) || hasExpression(value) || (v !== null && typeof v === "object")) return { reason: `its environment variable ${k} is not a plain value` };
    env[k] = value;
  }
  const all = (job["steps"] ?? []) as Doc[];
  const deciding = deciders(all);
  const steps: Step[] = [];
  const toolchain: string[] = [];
  const images: string[] = [];
  for (const step of all) {
    if (typeof step["uses"] === "string") {
      const image = toolchainImage(step);
      if (image) images.push(image);
      const inputs = (step["with"] ?? {}) as Record<string, unknown>;
      if (SETUP_RUBY.test(step["uses"]) && String(inputs["bundler-cache"]).trim() === "true") {
        const at = resolveKnown(String(inputs["working-directory"] ?? defaultDir(job) ?? defaultDir(doc) ?? "."), base);
        if (hasExpression(at) || at.split("/").includes("..") || at.startsWith("/")) return { reason: "setup-ruby installs gems in a folder it cannot resolve here" };
        steps.push({ name: "bundle install", setup: true, run: RUBY_INSTALL, dir: within(at) });
      }
      if (NEEDLESS_ACTION.test(step["uses"])) continue;
      return { reason: `it uses ${step["uses"]}, which runs only on the CI` };
    }
    if (typeof step["run"] !== "string") continue;
    // A step that only works out which later steps run: for a change under test they all run.
    if (typeof step["id"] === "string" && deciding.has(step["id"]) && step["run"].includes("GITHUB_OUTPUT")) continue;
    if (step["if"] !== undefined) {
      const condition = String(step["if"]).replace(/^\$\{\{\s*|\s*\}\}$/g, "");
      if (FAILURE_CONDITION.test(condition)) continue;
      if (!CHANGE_CONDITION.test(condition)) return { reason: `a step runs only when ${condition}` };
    }
    const run0 = resolveKnown(step["run"], base);
    const stepEnvRaw = Object.fromEntries(Object.entries((step["env"] ?? {}) as Record<string, unknown>).map(([k, v]) => [k, resolveKnown(String(v ?? ""), base)]));
    const wd = step["working-directory"] === undefined ? undefined : resolveKnown(String(step["working-directory"]), base);
    if (hasExpression(run0) || hasExpression(stepEnvRaw) || hasExpression(wd)) return { reason: "a step uses ${{ }} expressions it cannot resolve here" };
    const shell = step["shell"];
    if (shell !== undefined && !/^(bash|sh)\b/.test(String(shell))) return { reason: `a step runs in ${String(shell)}` };
    const dir = String(wd ?? defaultDir(job) ?? defaultDir(doc) ?? ".");
    if (dir.split("/").includes("..") || dir.startsWith("/")) return { reason: "a step runs outside the repository" };
    const stepEnv = Object.entries(stepEnvRaw).map(([k, v]) => (ENV_NAME.test(k) ? `export ${k}=${quote(v)}` : null));
    if (stepEnv.includes(null)) return { reason: "a step's environment is not plain values" };
    const lines = run0.trim().split("\n");
    toolchain.push(...lines.filter((l) => TOOLCHAIN_STEP.test(l.trim())).map((l) => l.trim()));
    const run = lines.filter((l) => !TOOLCHAIN_STEP.test(l.trim())).join("\n").trim();
    if (run === "") continue;
    const first = run.split("\n")[0]!.trim();
    const named = typeof step["name"] === "string" && step["name"].trim() !== "" ? step["name"].trim() : first;
    const taken = new Set(steps.map((s) => s.name));
    let stepName = named.slice(0, STEP_NAME_MAX);
    for (let n = 2; taken.has(stepName); n++) stepName = `${named.slice(0, STEP_NAME_MAX - 6)} (${n})`;
    const setup = SETUP_STEP_NAME.test(named) || run.split("\n").every((l) => l.trim() === "" || SETUP_STEP_RUN.test(l.trim()));
    steps.push({ name: stepName, setup, run, dir: within(dir), ...(stepEnv.length > 0 ? { env: stepEnv as string[] } : {}) });
  }
  if (steps.length === 0) return { reason: "it runs no commands" };
  return { steps, env, toolchain, images };
}

function packageScripts(root: string, dir: string): Record<string, string> {
  try {
    const scripts = (JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return Object.fromEntries(Object.entries(scripts).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  } catch {
    // No package.json there, or not JSON: no scripts.
    return {};
  }
}

/**
 * The node --test command with a JUnit reporter added, or undefined when
 * the script is not one plain node --test command. node pairs each reporter
 * with a destination, and its flags must come before the test files.
 */
export function nodeTestReportCommand(script: string): string | undefined {
  if (/["'`|;&<>$]/.test(script)) return undefined;
  const tokens = script.trim().split(/\s+/);
  if (tokens[0] !== "node" || !tokens.includes("--test")) return undefined;
  const kept = tokens.filter((t, i) => !/^--test-reporter(-destination)?(=|$)/.test(t) && !/^--test-reporter(-destination)?$/.test(tokens[i - 1] ?? ""));
  const i = kept.indexOf("--test");
  return [...kept.slice(0, i + 1), `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=${JUNIT_FILE}`, ...kept.slice(i + 1)].join(" ");
}

/** The recipe of a make target in the folder's Makefile, or undefined when there is none. */
function makeRecipe(root: string, dir: string, target: string): string | undefined {
  const file = ["GNUmakefile", "makefile", "Makefile"].map((f) => join(root, dir, f)).find((f) => existsSync(f));
  if (!file) return undefined;
  const lines = readFileSync(file, "utf8").split("\n");
  const at = lines.findIndex((l) => {
    const rule = /^([^\s#=:][^=:]*):(?!=)/.exec(l);
    return rule !== null && rule[1]!.trim().split(/\s+/).includes(target);
  });
  if (at < 0) return undefined;
  const recipe: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith("\t")) break;
    recipe.push(l.trim());
  }
  return recipe.join("\n");
}

// Runners that pass a Python test command on: `poetry run pytest`, `python -m pytest`.
const PYTHON_RUNNER = /^((poetry|uv|pdm|pipenv) run |python3? -m )/;

/**
 * Whether the step runs pytest in its own folder with no report of its own:
 * directly, or as a make target whose recipe does. pytest reads extra
 * arguments from PYTEST_ADDOPTS, which reaches it through make and poetry run.
 */
function pytestReportable(root: string, step: Step): boolean {
  const run = step.run.replace(PYTHON_RUNNER, "");
  const target = /^make ([\w.-]+)$/.exec(run)?.[1];
  const text = target ? makeRecipe(root, step.dir, target) ?? "" : run;
  if (!/(^|[\s(])(pytest|PYTEST)\b/.test(text)) return false;
  // A recipe that changes folder or writes its own report puts it where setup cannot promise.
  return !/junitxml|(^|[\s;&])cd\s/.test(`${step.run}\n${text}`);
}

// A test script that is the runner alone, with nothing of its own (a config, a filter) its related-test selection would leave out.
const PLAIN_RUNNER = /^\s*(?:npx |pnpm exec |yarn |bunx )?(vitest|jest)( run)?\s*$/;

/**
 * The check's `narrow` command for a root test step whose script is the
 * runner alone: the runner's own selection of the tests related to
 * the changed files, writing the same report as the whole run. Undefined for
 * any other step: nothing is invented.
 */
function narrowFor(root: string, step: Step, text: string, report: string): string | undefined {
  const runner = PLAIN_RUNNER.exec(text)?.[1] as RelatedTestRunner | undefined;
  if (step.dir !== "." || runner === undefined) return undefined;
  return `${relatedTests(runner, installFor(root, ".").split(" ")[0]!, NARROW_FILES)} --passWithNoTests ${report}`;
}

/** The step with a per-test report added for its runner, and its narrow command where it has one; undefined when it is not a test step setup can add a report to. */
function withReport(root: string, step: Step): { readonly step: Step; readonly report: CheckReport; readonly narrow?: string } | undefined {
  if (step.run.includes("\n")) return undefined;
  const script = /^(npm|bun|pnpm|yarn)( run)? (\S+)/.exec(step.run);
  const name = script ? (script[3] === "test" && !script[2] ? "test" : script[3]!) : null;
  const text = name ? packageScripts(root, step.dir)[name] ?? "" : step.run;
  // npm needs `--` before arguments for the script; bun, pnpm and yarn pass them on.
  const pass = script?.[1] === "npm" ? " --" : "";
  const at = (file: string): string => (step.dir === "." ? file : `${step.dir}/${file}`);
  const as = (run: string): Step => ({ ...step, run });
  const narrowing = (report: string) => {
    const narrow = narrowFor(root, step, text, report);
    return narrow ? { narrow } : {};
  };
  const vitestReport = `--reporter=default --reporter=junit --outputFile.junit=${JUNIT_FILE}`;
  const jestReport = `--json --outputFile=${JSON_FILE}`;
  if (/\bvitest\b/.test(text)) return { step: as(`${step.run}${pass} ${vitestReport}`), report: { format: "junit-xml", path: at(JUNIT_FILE) }, ...narrowing(vitestReport) };
  if (/\bjest\b/.test(text)) return { step: as(`${step.run}${pass} ${jestReport}`), report: { format: "json-test-reporter", path: at(JSON_FILE) }, ...narrowing(jestReport) };
  const node = nodeTestReportCommand(text);
  if (node) return { step: as(node), report: { format: "junit-xml", path: at(JUNIT_FILE) } };
  if (pytestReportable(root, step)) return { step: as(`PYTEST_ADDOPTS=--junitxml=${JUNIT_FILE} ${step.run}`), report: { format: "junit-xml", path: at(JUNIT_FILE) } };
  const jvm = jvmReportGlob(step.run);
  if (jvm) return { step, report: { format: "junit-xml", path: at(jvm) } };
  const go = goTestReport(step.run);
  if (go) return { step: as(go), report: { format: "go-test", path: at(GO_TEST_FILE) } };
  return undefined;
}

// Maven and Gradle write a JUnit XML per test class under each module's build folder; the report is all of them.
const MAVEN_REPORTS = "**/target/{surefire,failsafe}-reports/TEST-*.xml";
const GRADLE_REPORTS = "**/build/test-results/test/TEST-*.xml";

/** Where a Maven or Gradle step that runs tests leaves its reports (a glob), or undefined for any other step. */
function jvmReportGlob(run: string): string | undefined {
  if (/[|>;&]/.test(run)) return undefined;
  if (/^(\.\/mvnw|mvnw|mvn)\b.*\b(test|verify|install|package)\b/.test(run)) return MAVEN_REPORTS;
  if (/^(\.\/gradlew|gradlew|gradle)\b.*\b(test|check|build)\b/.test(run)) return GRADLE_REPORTS;
  return undefined;
}

/** A plain `go test` run as one that also lists each test (-v) and keeps that list; the exit status stays go test's, not tee's. */
function goTestReport(run: string): string | undefined {
  const m = /^go test\b(?!.*(?:-json|[|>;&]))(.*)$/.exec(run);
  if (!m) return undefined;
  const args = /(^|\s)-v(\s|$)/.test(m[1]!) ? m[1]! : ` -v${m[1]!}`;
  return `set -o pipefail && go test${args} 2>&1 | tee ${GO_TEST_FILE}`;
}

/** A job as its check: the first test step that can write a report writes it (one report per check); and that step, as it was and with the report. */
function jobCheck(root: string, steps: readonly Step[], env: Readonly<Record<string, string>>, needs: readonly CheckNeed[]): { readonly check: ProjectCheck; readonly tested?: NonNullable<CiJob["report"]> } {
  let report: CheckReport | undefined;
  let tested: NonNullable<CiJob["report"]> | undefined;
  let narrow: string | undefined;
  const reported = steps.map((s) => {
    if (report) return s;
    const r = withReport(root, s);
    if (!r) return s;
    report = r.report;
    tested = { original: s.run, run: r.step.run, format: r.report.format, path: r.report.path };
    // Narrowed only when the tests are the job's whole work: a narrow run stands in for every step but its setup.
    if (r.narrow && steps.every((x) => x === s || x.setup)) narrow = [...(s.env ?? []), r.narrow].join("\n");
    return r.step;
  });
  // Each CI step a step of the check, so one that fails does not stop the rest (ADR-066 D9); CI=true as the CI sets it.
  const checkSteps: CheckStep[] = reported.map((s) => ({ name: s.name, run: [...(s.env ?? []), s.run].join("\n"), ...(s.dir !== "." ? { dir: s.dir } : {}), ...(s.setup ? { setup: true } : {}) }));
  const checkEnv = { CI: "true", GITHUB_OUTPUT: "/dev/null", GITHUB_STEP_SUMMARY: "/dev/null", ...env };
  return { check: { run: stepsScript(checkSteps), steps: checkSteps, env: checkEnv, ...(report ? { report } : {}), ...(narrow ? { narrow } : {}), ...(needs.length > 0 ? { needs } : {}) }, ...(tested ? { tested } : {}) };
}

/** The jobs of the workflows that run on `event` into `base`, as checks and the jobs left out. */
function fromWorkflows(root: string, event: "pull_request" | "push", base: string | undefined): Omit<DetectedChecks, "source"> & { readonly files: readonly string[] } {
  const checks: Record<string, ProjectCheck> = {};
  const skipped: SkippedJob[] = [];
  const merges: SkippedJob[] = [];
  const ciJobs: CiJob[] = [];
  const toolchain = new Set<string>();
  const images = new Set<string>();
  const files: string[] = [];
  for (const { file, doc } of workflows(root).filter((w) => triggeredBy(w.doc, event, base))) {
    files.push(file);
    for (const [id, job] of Object.entries((doc["jobs"] ?? {}) as Record<string, Doc>)) {
      const selfMerging = ((job?.["steps"] ?? []) as Doc[]).some((s) => SELF_MERGE.test(String(s["run"] ?? "")) || SELF_MERGE.test(String(s["uses"] ?? "")));
      if (selfMerging) merges.push({ file, job: id, reason: "it merges the pull request it runs on" });
      const read = readJob(id, job ?? {}, doc, base);
      // The CI runs the job whatever this machine could: it can be a gate unless it ships or merges, may not run, or names its runs per matrix entry.
      const runName = typeof job?.["name"] === "string" && !hasExpression(job["name"]) ? job["name"] : id;
      // A workflow that starts only for some paths gives a check most changes never see: not a gate to require. One that only skips some paths (paths-ignore) starts for nearly every change: a gate, excused by the certifier when a change touches only those paths.
      // A name made by an expression reports as whatever it evaluates to, never as the job's id: no gate could match it (ADR-097).
      const templated = typeof job?.["name"] === "string" && hasExpression(job["name"]);
      const ciGate = event === "pull_request" && (pullRequestPathFilter(doc)?.paths.length ?? 0) === 0 && !selfMerging && !templated && !SHIPPING_JOB.test(`${id} ${runName}`) && job?.["if"] === undefined && (job?.["strategy"] as { matrix?: unknown } | undefined)?.matrix === undefined;
      if ("reason" in read) {
        skipped.push({ file, job: id, reason: read.reason });
        if (ciGate) ciJobs.push({ file, job: id, gate: runName });
        continue;
      }
      for (const t of read.toolchain) toolchain.add(t);
      for (const i of read.images) images.add(i);
      const { check, tested } = jobCheck(root, read.steps, read.env, servicesAsNeeds(job));
      if (ciGate) ciJobs.push({ file, job: id, gate: runName, ...(tested ? { report: tested } : {}) });
      let name = checkName(id);
      // The same job in two workflows runs once; a different one keeps both, named by workflow.
      if (checks[name] && JSON.stringify(checks[name]) === JSON.stringify(check)) continue;
      if (checks[name]) name = checkName(`${id}-${basename(file).replace(/\.ya?ml$/, "")}`);
      checks[name] = check;
    }
  }
  return { checks, skipped, toolchain: [...toolchain], merges_itself: merges, ci_jobs: ciJobs, files, ...(images.size > 0 ? { toolchain_images: [...images] } : {}) };
}

/**
 * The jobs of an Azure or GitLab pipeline as checks, as a
 * workflow's jobs are: its commands the check's steps, the CI machine's own
 * tool installs left to this one, an install a setup step. None is a gate:
 * the host names their runs in its own way.
 */
function fromPipelines(root: string): Omit<DetectedChecks, "source"> & { readonly files: readonly string[] } {
  const reads = [azurePipelines(root), gitlabCi(root)];
  const checks: Record<string, ProjectCheck> = {};
  const skipped: SkippedJob[] = reads.flatMap((r) => r.skipped.map((s) => ({ file: s.file, job: s.job, reason: s.reason })));
  const toolchain = new Set<string>();
  const asCheck = (job: PipelineJob): void => {
    if (NOT_A_CHECK_JOB.test(`${job.id} ${job.name}`)) return void skipped.push({ file: job.file, job: job.id, reason: "a deploy, release, merge or end-to-end job, not a check of one change" });
    if (Object.keys(job.env).some((k) => !ENV_NAME.test(k))) return void skipped.push({ file: job.file, job: job.id, reason: "its variables are not plain names" });
    const steps: Step[] = [];
    for (const c of job.commands) {
      if (c.dir.split("/").includes("..") || c.dir.startsWith("/")) return void skipped.push({ file: job.file, job: job.id, reason: "a step runs outside the repository" });
      const lines = c.run.split("\n");
      for (const l of lines.filter((x) => TOOLCHAIN_STEP.test(x.trim()))) toolchain.add(l.trim());
      const run = lines.filter((x) => !TOOLCHAIN_STEP.test(x.trim())).join("\n").trim();
      if (run === "") continue;
      const taken = new Set(steps.map((s) => s.name));
      let name = c.name.slice(0, STEP_NAME_MAX);
      for (let n = 2; taken.has(name); n++) name = `${c.name.slice(0, STEP_NAME_MAX - 6)} (${n})`;
      steps.push({ name, setup: SETUP_STEP_NAME.test(c.name) || run.split("\n").every((l) => l.trim() === "" || SETUP_STEP_RUN.test(l.trim())), run, dir: within(c.dir) });
    }
    if (steps.length === 0) return void skipped.push({ file: job.file, job: job.id, reason: "it runs no commands" });
    const { check } = jobCheck(root, steps, job.env, []);
    let name = checkName(job.id);
    if (checks[name] && JSON.stringify(checks[name]) === JSON.stringify(check)) return;
    if (checks[name]) name = checkName(`${job.id}-${basename(job.file).replace(/\.ya?ml$/, "")}`);
    checks[name] = check;
  };
  for (const r of reads) for (const job of r.jobs) asCheck(job);
  return { checks, skipped, toolchain: [...toolchain], merges_itself: [], ci_jobs: [], files: reads.flatMap((r) => r.files) };
}

/** The folder holding the project's package.json: the root, else its one app folder. */
function packageDir(root: string): string | null {
  if (existsSync(join(root, "package.json"))) return ".";
  const apps = readdirSync(root).filter((d) => !d.startsWith(".") && d !== "node_modules" && statSync(join(root, d)).isDirectory() && existsSync(join(root, d, "package.json")));
  return apps.length === 1 ? apps[0]! : null;
}

/** The install that reproduces the package.json in `dir` (from the repository root), by its lockfile. */
export function installFor(root: string, dir: string): string {
  const has = (f: string): boolean => existsSync(join(root, dir, f));
  return has("bun.lockb") || has("bun.lock") ? "bun install --frozen-lockfile"
    : has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile"
    : has("yarn.lock") ? "yarn install --frozen-lockfile"
    : has("package-lock.json") ? "npm ci --no-audit --no-fund"
    : "npm install --no-audit --no-fund";
}

// The package.json scripts a check runs, as the check each becomes; a project with both type-check spellings runs the first.
const PACKAGE_CHECKS: readonly (readonly [string, readonly string[]])[] = [["build", ["build"]], ["type_check", ["typecheck", "type-check"]], ["lint", ["lint"]], ["test_unit", ["test"]]];

/** The checks of the package.json in `dir` (from the repository root): its install, then build, type check, lint and tests. */
export function packageChecksAt(root: string, dir: string): Record<string, ProjectCheck> {
  const scripts = packageScripts(root, dir);
  const pm = installFor(root, dir).split(" ")[0]!;
  const checks: Record<string, ProjectCheck> = { install: { run: inDir(dir, installFor(root, dir)) } };
  for (const [name, candidates] of PACKAGE_CHECKS) {
    // `npm init`'s placeholder (echo "Error: no test specified" && exit 1) is not a test: running it can only fail.
    const script = candidates.find((c) => scripts[c] && !NO_TEST_PLACEHOLDER.test(scripts[c]!));
    if (!script) continue;
    const step: Step = { name: script, setup: false, run: pm === "npm" && script === "test" ? "npm test" : `${pm} run ${script}`, dir };
    const reported = name === "test_unit" ? withReport(root, step) : undefined;
    checks[name] = { run: inDir(dir, (reported?.step ?? step).run), ...(reported ? { report: reported.report } : {}), ...(reported?.narrow ? { narrow: reported.narrow } : {}) };
  }
  return checks;
}

const NO_TEST_PLACEHOLDER = /no test specified/i;

/** The checks the package.json at the root or in the one app folder runs: its install, then build, type check, lint and tests. */
function fromPackage(root: string): DetectedChecks {
  const dir = packageDir(root);
  if (dir === null) return { checks: {}, skipped: [], toolchain: [], merges_itself: [], ci_jobs: [], source: null };
  return { checks: packageChecksAt(root, dir), skipped: [], toolchain: [], merges_itself: [], ci_jobs: [], source: dir === "." ? "package.json" : `${dir}/package.json` };
}

/**
 * The checks this repository shows: the jobs of its CI workflows that run on
 * a pull request into `base` (else on a push), else its package.json.
 * `base` is the default branch; unknown, every such workflow counts.
 */
export function detectChecks(root: string, base?: string): DetectedChecks {
  for (const event of ["pull_request", "push"] as const) {
    const found = fromWorkflows(root, event, base);
    if (Object.keys(found.checks).length > 0) return { checks: found.checks, skipped: found.skipped, toolchain: found.toolchain, merges_itself: found.merges_itself, ci_jobs: found.ci_jobs, source: found.files.map((f) => `.github/workflows/${f}`).join(", "), ...(found.toolchain_images ? { toolchain_images: found.toolchain_images } : {}) };
    if (found.files.length > 0) {
      // CI runs on this branch but none of its jobs can run here: say which and why, and fall back to the manifests; the CI's jobs can still be certified on.
      const pkg = fromManifests(root);
      return { ...pkg, skipped: found.skipped, merges_itself: found.merges_itself, ci_jobs: found.ci_jobs };
    }
  }
  // With no GitHub Actions workflow at all, the pipeline another CI runs is what the project's checks are.
  if (workflows(root).length === 0) {
    const piped = fromPipelines(root);
    if (Object.keys(piped.checks).length > 0) return { checks: piped.checks, skipped: piped.skipped, toolchain: piped.toolchain, merges_itself: [], ci_jobs: [], source: piped.files.join(", ") };
    if (piped.files.length > 0) return { ...fromManifests(root), skipped: piped.skipped };
  }
  return fromManifests(root);
}

// A workspace's packages each become a check up to this many; a larger monorepo is better served by its root scripts or CI.
const MAX_PACKAGE_CHECKS = 12;

/**
 * The checks a repository with no CI shows through its manifests:
 * the package.json as before, its workspace's packages when the root runs no
 * tests, and each other stack's install, lint, type check and tests where
 * its config or lockfile names the tool. Nothing a manifest does not show.
 * One stack keeps the plain names; several are named by stack.
 */
function fromManifests(root: string): DetectedChecks {
  const groups: { readonly label: string; readonly checks: Record<string, ProjectCheck>; readonly source: string }[] = [];
  const js = fromPackage(root);
  if (Object.keys(js.checks).length > 0) groups.push({ label: js.source === "package.json" ? "js" : (js.source ?? "js").replace(/\/package\.json$/, ""), checks: { ...js.checks }, source: js.source ?? "package.json" });
  const jsGroup = groups[0];
  if (jsGroup && !jsGroup.checks["test_unit"]) {
    for (const dir of workspacePackages(root).slice(0, MAX_PACKAGE_CHECKS)) {
      const scripts = packageScripts(root, dir);
      if (!scripts["test"]) continue;
      const pm = installFor(root, ".").split(" ")[0]!;
      const step: Step = { name: "test", setup: false, run: pm === "npm" ? "npm test" : `${pm} run test`, dir };
      const reported = withReport(root, step);
      jsGroup.checks[`test_${dir.replace(/[^A-Za-z0-9]+/g, "_")}`] = { run: inDir(dir, (reported?.step ?? step).run), ...(reported ? { report: reported.report } : {}) };
    }
  }
  for (const dir of ["." , ...readdirSync(root).filter((d) => !d.startsWith(".") && d !== "node_modules" && statSync(join(root, d)).isDirectory())]) {
    for (const [language, checks] of stackChecks(root, dir)) groups.push({ label: dir === "." ? language : `${language}_${dir.replace(/[^A-Za-z0-9]+/g, "_")}`, checks, source: `${dir === "." ? "" : `${dir}/`}${MANIFEST_OF[language]}` });
  }
  if (groups.length === 0) return js;
  const checks: Record<string, ProjectCheck> = {};
  for (const g of groups) for (const [name, c] of Object.entries(g.checks)) checks[groups.length === 1 ? name : `${g.label}_${name}`] = c;
  return { checks, skipped: [], toolchain: [], merges_itself: [], ci_jobs: [], source: groups.map((g) => g.source).join(", ") };
}

const MANIFEST_OF: Readonly<Record<string, string>> = { python: "pyproject.toml", go: "go.mod", rust: "Cargo.toml", java: "pom.xml", gradle: "build.gradle", dotnet: "the .NET solution", ruby: "Gemfile", php: "composer.json" };

/** The folders a root package.json's workspaces (or pnpm-workspace.yaml) name, `dir/*` globs expanded one level. */
function workspacePackages(root: string): string[] {
  let patterns: string[] = [];
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { workspaces?: string[] | { packages?: string[] } };
    patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages ?? [];
  } catch {
    // No root package.json: no npm or yarn workspace.
  }
  if (patterns.length === 0 && existsSync(join(root, "pnpm-workspace.yaml"))) patterns = (readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").match(/^\s*-\s*['"]?([^'"\n]+)['"]?\s*$/gm) ?? []).map((l) => l.replace(/^\s*-\s*['"]?|['"]?\s*$/g, ""));
  const dirs: string[] = [];
  for (const p of patterns.filter((x) => !x.startsWith("!"))) {
    const glob = /^([^*]+)\/\*$/.exec(p);
    if (glob) {
      const base = glob[1]!;
      if (existsSync(join(root, base))) for (const d of readdirSync(join(root, base)).sort()) if (existsSync(join(root, base, d, "package.json"))) dirs.push(`${base}/${d}`);
    } else if (!p.includes("*") && existsSync(join(root, p, "package.json"))) dirs.push(p);
  }
  return dirs;
}

/** Each non-JS stack in one folder, as its checks; tools only where the repository names them. */
export function stackChecks(root: string, dir: string): [string, Record<string, ProjectCheck>][] {
  const at = (f: string): string => join(root, dir, f);
  const has = (f: string): boolean => existsSync(at(f));
  const text = (f: string): string => (has(f) ? readFileSync(at(f), "utf8") : "");
  const run = (command: string): ProjectCheck => ({ run: inDir(dir, command) });
  const out: [string, Record<string, ProjectCheck>][] = [];
  if (has("pyproject.toml") || has("requirements.txt") || has("Pipfile") || has("setup.py")) {
    const py = text("pyproject.toml");
    // A requirements file that names pytest only in a comment ("# via pytest") does not depend on it.
    const live = (t: string): string => t.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    const all = `${py}\n${live(text("requirements.txt"))}\n${live(text("requirements-dev.txt"))}\n${text("Pipfile")}`;
    const [install, runner] = has("poetry.lock") || /^\[tool\.poetry\]/m.test(py) ? ["poetry install --no-interaction", "poetry run "]
      : has("uv.lock") ? ["uv sync", "uv run "]
      : has("Pipfile") ? ["pipenv install --dev", "pipenv run "]
      : has("pdm.lock") ? ["pdm install", "pdm run "]
      : [has("requirements.txt") ? `python -m pip install -r requirements.txt${has("requirements-dev.txt") ? " -r requirements-dev.txt" : ""}` : "python -m pip install -e .", "python -m "];
    const checks: Record<string, ProjectCheck> = { install: run(install) };
    if (/\bruff\b/.test(all) || has("ruff.toml") || has(".ruff.toml")) checks["lint"] = run(`${runner}ruff check .`);
    if (/\bmypy\b/.test(all) || has("mypy.ini")) checks["type_check"] = run(`${runner}mypy .`);
    if (/\bpytest\b/.test(all) || has("pytest.ini") || has("conftest.py")) {
      const step: Step = { name: "test", setup: false, run: `${runner}pytest`, dir };
      const reported = withReport(root, step);
      checks["test_unit"] = { run: inDir(dir, (reported?.step ?? step).run), ...(reported ? { report: reported.report } : {}) };
    }
    out.push(["python", checks]);
  }
  if (has("go.mod")) {
    const goTest: Step = { name: "test", setup: false, run: "go test ./...", dir };
    const reported = withReport(root, goTest);
    out.push(["go", { install: run("go mod download"), lint: run("go vet ./..."), test_unit: { run: inDir(dir, (reported?.step ?? goTest).run), ...(reported ? { report: reported.report } : {}) } }]);
  }
  if (has("Cargo.toml")) out.push(["rust", { ...(has("clippy.toml") || has(".clippy.toml") ? { lint: run("cargo clippy --all-targets -- -D warnings") } : {}), test_unit: run(`cargo test${/^\[workspace\]/m.test(text("Cargo.toml")) ? " --workspace" : ""}`) }]);
  const jvmTest = (command: string): ProjectCheck => {
    const report = withReport(root, { name: "test", setup: false, run: command, dir });
    return { ...run(command), ...(report ? { report: report.report } : {}) };
  };
  if (has("pom.xml")) out.push(["java", { test_unit: jvmTest(has("mvnw") ? "./mvnw -B verify" : "mvn -B verify") }]);
  else if (has("build.gradle") || has("build.gradle.kts")) out.push(["gradle", { test_unit: jvmTest(has("gradlew") ? "./gradlew check" : "gradle check") }]);
  if (readdirSync(join(root, dir)).some((f) => f.endsWith(".sln") || f.endsWith(".slnx") || f.endsWith(".slnf") || f.endsWith(".csproj"))) out.push(["dotnet", { test_unit: run("dotnet test") }]);
  if (has("Gemfile")) {
    const test = has(".rspec") || existsSync(at("spec")) ? "bundle exec rspec" : has("Rakefile") ? "bundle exec rake" : null;
    out.push(["ruby", { install: run("bundle install"), ...(test ? { test_unit: run(test) } : {}) }]);
  }
  if (has("composer.json")) {
    const scripts = (() => {
      try {
        return (JSON.parse(text("composer.json")) as { scripts?: Record<string, unknown> }).scripts ?? {};
      } catch {
        // Not JSON: no scripts.
        return {};
      }
    })();
    out.push(["php", { install: run("composer install --no-interaction"), ...("test" in scripts ? { test_unit: run("composer test") } : {}) }]);
  }
  return out;
}
