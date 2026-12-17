// One probe of a recipe (BOOT.1, docs/bootstrap-loop.md §4 step 2): the
// recipe's install, build and test commands run for real, per workspace, in
// a worktree of the base commit, through an injected executor (a sandbox
// container, or this host the way the project's own checks run here). The
// result is facts only: exit codes, durations, redacted output tails and the
// test counts a report showed. Judging them is judge.ts.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { hostVenvDir, inHostVenv } from "../evidence/host-python.ts";
import { runShell, shellQuote, type GateExec } from "../evidence/command-gate.ts";
import { collectsHoldout } from "../loop/holdout-vitest.ts";
import { testReportFrom, type TestReport } from "../evidence/test-results.ts";
import { redactText } from "../harness/redaction.ts";
import type { ServiceProvider } from "../runtime/runner/services.ts";
import { classifyStep, failureSignature, tailOf, testProgress } from "./classify.ts";
import { canaryFor } from "./holdout-canary.ts";
import { missingPrograms, missingPythonPackages } from "./programs.ts";
import type { Recipe, RecipeCommand, RecipeService, RecipeTest, RecipeWorkspace } from "./recipe.ts";
import { BootstrapError, type ExecutionKind, type ProbeResult, type StepClass, type StepName, type StepProbe, type TestCounts, type TestProgress, type WorkspaceProbe } from "./types.ts";

// What a step's output tail keeps: enough for a person and the repair agent to see why, bounded for the record.
const OUTPUT_TAIL_CHARS = 6_000;
// A report larger than this is not one a probe reads (command-gate.ts keeps the same bound).
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
// Failing test names kept in a baseline.
const MAX_FAILING_NAMES = 200;
// The variables a probe lets through from the host: enough to run a toolchain, none of its credentials.
const HOST_ENV_ALLOWLIST: readonly string[] = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TERM", "USER", "LOGNAME", "SHELL", "TZ", "NVM_DIR", "PYENV_ROOT", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "JAVA_HOME", "SDKMAN_DIR", "DOTNET_ROOT"];

export interface ProbeDeps {
  /** One executor for every workspace (this host, or a container). */
  readonly exec?: GateExec;
  /** An executor per workspace, when workspaces run in images of their own; wins over `exec`. */
  readonly execFor?: (ws: RecipeWorkspace) => GateExec;
  readonly execution?: ExecutionKind;
  /** Starts the recipe's services (Docker); absent, a recipe with services runs without them and says so. */
  readonly services?: ServiceProvider;
  /** The environment commands run in, over the scrubbed host allowlist; tests pass their own. */
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Run only these steps (the install a canary needs, then the canary); every step when absent. */
  readonly only?: readonly StepName[];
  /** Each command's limit when the recipe names none. */
  readonly stepTimeoutMs: number;
  /** A test step with no limit of its own is cut here, and said to be a sample (the CI's run is the whole suite); 0 or absent: the step limit. */
  readonly testSmokeMs?: number;
  /**
   * Within the sample, the soft cut: once this long has passed, the test step ends as soon as test files are
   * seen finishing; until any have, it goes on to the sample limit, so a slow start is not taken for a hang. 0 or absent: none.
   */
  readonly testSoftCutMs?: number;
  /** Runners the detectors imply, each proven by a canary test written under holdout/ and run as the inspection runs it. */
  readonly detectedCanaries?: readonly { readonly dir: string; readonly runner: string; readonly run: string }[];
  readonly now?: () => number;
  /** Told as each step starts, as a running test step counts files done, and as it ends, so a person can watch the probe (BOOT.6). */
  readonly onStep?: (e: { readonly phase: "started"; readonly workspace: string; readonly step: StepName; readonly run: string } | { readonly phase: "progress"; readonly workspace: string; readonly step: StepName; readonly progress: TestProgress; readonly elapsed_ms: number } | { readonly phase: "finished"; readonly probe: StepProbe }) => void;
}

/** The variables of `source` a probe's commands may see. */
export function scrubbedEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of HOST_ENV_ALLOWLIST) if (source[k] !== undefined) out[k] = source[k];
  return out;
}

const SCHEME_BY_IMAGE: readonly (readonly [RegExp, string])[] = [
  [/postgres|pgvector|timescale/i, "postgres"], [/mysql|mariadb/i, "mysql"], [/mongo/i, "mongodb"], [/redis|valkey/i, "redis"],
  [/rabbitmq/i, "amqp"], [/elasticsearch|opensearch/i, "http"], [/minio/i, "http"], [/nats/i, "nats"],
];

/** A connection URL for a started service, as a variable derived from it reads: its scheme from its image, loopback, its port. */
export function derivedUrl(service: RecipeService, port: number): string {
  const scheme = SCHEME_BY_IMAGE.find(([re]) => re.test(service.image))?.[1] ?? "tcp";
  const user = scheme === "postgres" ? "postgres:dummy@" : scheme === "mysql" ? "root:dummy@" : "";
  return `${scheme}://${user}127.0.0.1:${port}`;
}

/** `value` as one word of a shell line. */
const quote = (value: string): string => shellQuote(value);

/**
 * What a command needs said in the command itself when it runs in a
 * container. Each step is a container of its own, and the container exec does
 * not carry the caller's environment: so the recipe's variables are exported
 * here, and HOME is made a folder inside the worktree, which every step of
 * the probe mounts. What an install writes outside the project (pip's user
 * site, the pnpm store, ~/.m2, ~/.nuget, gems, a tool a guard installed) is
 * then still there for the test step, and is gone with the worktree.
 */
export function containerPrelude(worktree: string, env: NodeJS.ProcessEnv): string {
  const lines = [
    `export HOME=${quote(join(worktree, ".tera-home"))}`,
    'mkdir -p "$HOME"',
    'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"',
    // A Debian python is "externally managed" (PEP 668): the install lands in HOME, which is the project's own, so say so once.
    "export PIP_BREAK_SYSTEM_PACKAGES=1",
    ...Object.entries(env).filter(([k, v]) => !HOST_ENV_ALLOWLIST.includes(k) && typeof v === "string").map(([k, v]) => `export ${k}=${quote(v as string)}`),
  ];
  return lines.join("\n");
}

/** The environment a recipe's commands run in: the scrubbed base, CI=true, and each variable the recipe says how to satisfy. */
export function recipeEnv(recipe: Recipe, base: NodeJS.ProcessEnv, ports: Readonly<Record<string, number>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, CI: "true" };
  for (const [name, spec] of Object.entries(recipe.env)) {
    if (spec.kind === "dummy") env[name] = "dummy";
    else if (spec.kind === "value") env[name] = spec.value;
    else if (spec.kind === "derived_from_service") {
      const s = recipe.services.find((x) => x.name === spec.service);
      if (s) env[name] = derivedUrl(s, ports[s.name] ?? s.port ?? s.container_port);
    }
    // `external` is a value only a person has: it is left unset so the failure names it.
  }
  return env;
}

function countsFrom(report: TestReport): TestCounts | undefined {
  if (report.status !== "parsed") return undefined;
  const failing = report.results.filter((r) => r.outcome === "FAIL").map((r) => (r.suite ? `${r.suite} > ${r.name}` : r.name));
  return { total: report.results.filter((r) => r.outcome !== "NOT_RUN").length, failed: failing.length, failing: failing.slice(0, MAX_FAILING_NAMES) };
}

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decodeXml = (t: string): string => t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (XML_ENTITIES[e] ?? m)));
// Enough of each failure to see why, for the few that are shown and for spotting a missing program.
const MAX_MESSAGES = 60;
// A test that captured a script's output keeps the part that names what is missing, which may be far into a long assertion.
const MESSAGE_CHARS = 6_000;

/**
 * Why tests failed, from a JUnit report's `<failure>`/`<error>` elements: the
 * message and the text under it, where a runner puts the subprocess output a
 * test captured ("jq: command not found") that never reaches the console.
 * The evidence parser is for certification; this is only for reading a probe.
 */
export function junitFailureMessages(xml: string): { readonly name: string; readonly message: string }[] {
  const out: { name: string; message: string }[] = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const body = m[2] ?? "";
    const f = /<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/.exec(body);
    if (!f) continue;
    const name = /\bname="([^"]*)"/.exec(m[1] ?? "")?.[1] ?? "";
    const attr = /\bmessage="([^"]*)"/.exec(f[1] ?? "")?.[1] ?? "";
    out.push({ name: decodeXml(name), message: decodeXml(`${attr}\n${(f[2] ?? "").replace(/<!\[CDATA\[|\]\]>/g, "")}`).trim().slice(0, MESSAGE_CHARS) });
    if (out.length >= MAX_MESSAGES) break;
  }
  return out;
}

function readReport(path: string, format: RecipeTest["report"]): (TestCounts & { readonly messages: readonly { name: string; message: string }[] }) | undefined {
  if (!format) return undefined;
  if (!existsSync(path) || statSync(path).size > MAX_REPORT_BYTES) return undefined;
  const text = readFileSync(path, "utf8");
  const counts = countsFrom(testReportFrom(format.format, text));
  return counts ? { ...counts, messages: format.format === "junit-xml" ? junitFailureMessages(text) : [] } : undefined;
}

// How often a running test step's progress is read and told, and how much of its output is kept to read it from.
const PROGRESS_EVERY_MS = 5_000;
const PROGRESS_KEEP_CHARS = 4 * 1024 * 1024;

// A sandbox answers at once once its image is there; longer means it is not answering.
const SIGHT_TIMEOUT_MS = 120_000;

/**
 * Before any of the project's commands run in a container: the container
 * reads a token the host wrote in this worktree, and can write beside it.
 * Otherwise the sandbox has the wrong folder (an empty mount looks like a
 * broken project, and repairs would chase it), and the bootstrap stops as
 * sandbox_unavailable before it asks the organization's agent anything.
 */
async function assertSandboxSees(worktree: string, exec: GateExec, env: NodeJS.ProcessEnv): Promise<void> {
  const home = join(worktree, ".tera-home");
  mkdirSync(home, { recursive: true });
  const token = randomBytes(16).toString("hex");
  writeFileSync(join(home, ".sight"), token);
  const result = await exec(`${containerPrelude(worktree, env)}\ncat "$HOME/.sight" && touch "$HOME/.sight-written"`, worktree, SIGHT_TIMEOUT_MS, env);
  if (result.exitCode === 0 && result.output.includes(token)) return;
  const why = redactText(result.output).split("\n").filter((l) => l.trim() !== "" && !/tini/i.test(l)).slice(-2).join(" ").slice(0, 300);
  throw new BootstrapError(`the sandbox could not ${result.exitCode === 0 ? "see" : "read and write"} the repository it was given, so none of the project's commands ran and no repair was asked for (${result.timedOut ? "it did not answer" : why || `exit ${result.exitCode}`})`, "bootstrap.sandbox_unavailable");
}

const commandOf = (ws: RecipeWorkspace, step: "install" | "build" | "test"): RecipeTest | undefined => ws[step];

/**
 * Runs `recipe` in `worktree`. Never throws for a project's own failure:
 * each step's result is data. A step runs only when the ones before it in its
 * workspace passed (install, then build, then test); the rest are `skipped`.
 */
export async function probeRecipe(recipe: Recipe, worktree: string, deps: ProbeDeps): Promise<ProbeResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const baseEnv = deps.baseEnv ?? scrubbedEnv(process.env);

  // Services the recipe says the project needs, started once for the whole probe.
  const needs = recipe.services.map((s) => ({ name: s.name, host: "localhost", port: s.port ?? s.container_port, image: s.image, container_port: s.container_port, ...(s.env ? { env: s.env } : {}) }));
  const servicesFailed: { name: string; detail: string }[] = [];
  let services: Awaited<ReturnType<ServiceProvider["start"]>> | undefined;
  const ports: Record<string, number> = {};
  if (needs.length > 0) {
    if (deps.services) {
      services = await deps.services.start(needs, async () => []);
      servicesFailed.push(...services.failed);
      for (const n of services.needs) ports[n.name] = n.port;
    } else {
      for (const n of needs) servicesFailed.push({ name: n.name, detail: `no Docker to start ${n.image}` });
    }
  }
  const env = services ? services.env(recipeEnv(recipe, baseEnv, ports)) : recipeEnv(recipe, baseEnv, ports);

  const workspaces: WorkspaceProbe[] = [];
  try {
    for (const ws of recipe.workspaces) {
      const exec: GateExec = deps.execFor ? deps.execFor(ws) : (deps.exec ?? runShell);
      if (deps.execution === "container") await assertSandboxSees(worktree, exec, env);
      const steps: StepProbe[] = [];
      // A failed install or build leaves nothing the later steps could say: they are skipped, not guessed.
      let blocked = false;
      for (const name of ["install", "build", "test"] as const) {
        const cmd = commandOf(ws, name);
        if (!cmd || (deps.only && !deps.only.includes(name))) continue;
        if (blocked) {
          const skipped: StepProbe = { step: name, workspace: ws.dir, run: cmd.run, exit_code: null, class: "skipped", duration_ms: 0, output_tail: "", signature: null };
          steps.push(skipped);
          deps.onStep?.({ phase: "finished", probe: skipped });
          continue;
        }
        deps.onStep?.({ phase: "started", workspace: ws.dir, step: name, run: cmd.run });
        const step = await runStep(name, ws, cmd, worktree, env, exec, deps, now, (progress, elapsed_ms) => deps.onStep?.({ phase: "progress", workspace: ws.dir, step: name, progress, elapsed_ms }));
        steps.push(step);
        deps.onStep?.({ phase: "finished", probe: step });
        if (name !== "test" && step.class !== "pass") blocked = true;
      }
      if (ws.holdout?.canary && (!deps.only || deps.only.includes("holdout_canary"))) {
        const run = ws.holdout.run.replaceAll("{file}", shellQuote(ws.holdout.canary));
        const dir = ws.holdout.dir ?? ws.dir;
        if (!blocked) deps.onStep?.({ phase: "started", workspace: ws.dir, step: "holdout_canary", run });
        const canary: StepProbe = blocked
          ? { step: "holdout_canary", workspace: ws.dir, run, exit_code: null, class: "skipped", duration_ms: 0, output_tail: "", signature: null }
          : await runStep("holdout_canary", ws, { run, dir }, worktree, env, exec, deps, now);
        steps.push(canary);
        deps.onStep?.({ phase: "finished", probe: canary });
      }
      workspaces.push({ dir: ws.dir, stack: ws.stack, steps });
    }
    // A detected runner is proven in the workspace that covers its folder, once that workspace installed and built.
    for (const c of deps.detectedCanaries ?? []) {
      if (deps.only && !deps.only.includes("holdout_canary")) break;
      const spec = canaryFor(c.runner);
      const covering = recipe.workspaces.filter((w) => w.dir === "." || c.dir === w.dir || c.dir.startsWith(`${w.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
      const probed = covering ? workspaces.find((p) => p.dir === covering.dir) : undefined;
      if (!spec || !covering || !probed || covering.holdout || probed.steps.some((s) => s.step !== "test" && s.class !== "pass")) continue;
      const cwd = resolve(worktree, c.dir);
      mkdirSync(dirname(join(cwd, spec.path)), { recursive: true });
      writeFileSync(join(cwd, spec.path), spec.content);
      const run = collectsHoldout(c.run, cwd).replaceAll("{file}", shellQuote(spec.path));
      const exec: GateExec = deps.execFor ? deps.execFor(covering) : (deps.exec ?? runShell);
      deps.onStep?.({ phase: "started", workspace: covering.dir, step: "holdout_canary", run });
      const step: StepProbe = { ...(await runStep("holdout_canary", covering, { run, dir: c.dir }, worktree, env, exec, deps, now)), runner: c.runner };
      (probed.steps as StepProbe[]).push(step);
      deps.onStep?.({ phase: "finished", probe: step });
    }
  } finally {
    services?.stop();
  }
  return {
    workspaces,
    services_started: services ? [...services.started] : [],
    services_failed: servicesFailed,
    duration_ms: now() - started,
    execution: deps.execution ?? "host",
  };
}

async function runStep(
  name: StepName,
  ws: RecipeWorkspace,
  cmd: RecipeCommand & { readonly report?: RecipeTest["report"] },
  worktree: string,
  env: NodeJS.ProcessEnv,
  exec: GateExec,
  deps: ProbeDeps,
  now: () => number,
  onProgress?: (progress: TestProgress, elapsedMs: number) => void,
): Promise<StepProbe> {
  const cwd = resolve(worktree, cmd.dir ?? ws.dir);
  // A limit the recipe names is a person's; without one, tests are sampled at the smoke limit, below the step's.
  const own = (cmd.timeout_s ?? 0) > 0 ? cmd.timeout_s! * 1000 : 0;
  const smoke = name === "test" && own === 0 && (deps.testSmokeMs ?? 0) > 0 && deps.testSmokeMs! < deps.stepTimeoutMs ? deps.testSmokeMs! : 0;
  const limit = own > 0 ? own : smoke > 0 ? smoke : deps.stepTimeoutMs;
  const begun = now();
  // The soft cut: past it, a test step that has finished files is ended, and one that has not is left to the sample limit.
  const soft = smoke > 0 && (deps.testSoftCutMs ?? 0) > 0 && deps.testSoftCutMs! < smoke ? deps.testSoftCutMs! : 0;
  const cut = new AbortController();
  let pastSoft = false;
  let softCut = false;
  const endIfRunning = (): void => {
    if (pastSoft && !softCut && testProgress(seen) !== null) {
      softCut = true;
      cut.abort();
    }
  };
  const softTimer = soft > 0 ? setTimeout(() => {
    pastSoft = true;
    endIfRunning();
  }, soft) : undefined;
  // What a test step has printed, read every few seconds for how far it has got; told only when it moved.
  let seen = "";
  let lastTold: TestProgress | null = null;
  let lastAt = begun;
  const onOutput = name === "test" && (onProgress || soft > 0) ? (chunk: string): void => {
    seen = (seen + chunk).slice(-PROGRESS_KEEP_CHARS);
    endIfRunning();
    if (!onProgress) return;
    const t = now();
    if (t - lastAt < PROGRESS_EVERY_MS) return;
    lastAt = t;
    const p = testProgress(seen);
    if (p && (lastTold === null || p.done !== lastTold.done || p.unit !== lastTold.unit)) {
      lastTold = p;
      onProgress(p, t - begun);
    }
  } : undefined;
  // As the CI runs a step (bash -e): its first failing line fails it.
  const script = deps.execution === "container" ? `${containerPrelude(worktree, env)}\nset -e\n${cmd.run}` : `set -e\n${inHostVenv(cmd.run, hostVenvDir(worktree))}`;
  let result: Awaited<ReturnType<GateExec>>;
  try {
    result = await exec(script, cwd, limit, env, onOutput, soft > 0 ? cut.signal : undefined);
  } finally {
    if (softTimer) clearTimeout(softTimer);
  }
  const output = redactText(result.output);
  const report = name === "test" && cmd.report ? readReport(resolve(cwd, cmd.report.path), cmd.report) : undefined;
  // What the failing tests said joins the console's output: a missing program shows in a test's captured stderr, not in the runner's summary.
  const why = report ? report.messages.map((m) => m.message).join("\n") : "";
  const stepClass: StepClass = classifyStep({ step: name, exit_code: result.exitCode, timed_out: result.timedOut, output: why ? `${output}\n${why}` : output, report: report ? { total: report.total, failed: report.failed } : undefined, sampled: smoke > 0 && limit === smoke });
  const progress = stepClass === "unfinished" ? (testProgress(output) ?? undefined) : undefined;
  const sampleMinutes = Math.max(1, Math.round((softCut ? soft : limit) / 60_000));
  const whole = why ? `${output}\n${why}` : output;
  const programs = stepClass === "pass" ? [] : missingPrograms(whole);
  const python = stepClass === "pass" ? [] : missingPythonPackages(whole);
  return {
    step: name,
    workspace: ws.dir,
    run: cmd.run,
    exit_code: result.exitCode,
    class: stepClass,
    duration_ms: now() - begun,
    // The failing tests' own messages are kept after the console's tail, so a reader (and the repair agent) sees why.
    output_tail: tailOf(why && stepClass !== "pass" ? `${output}\n--- why tests failed ---\n${report!.messages.slice(0, 12).map((m) => `${m.name}: ${m.message.split("\n")[0]}`).join("\n")}\n${why}` : output, OUTPUT_TAIL_CHARS),
    signature: stepClass === "pass" ? null
      : stepClass === "unfinished" ? `tests did not finish within the ${sampleMinutes}-minute sample${progress ? `; ${progress.done}${progress.unit === "percent" ? "%" : ` ${progress.unit}`} had finished` : ""}`
      : failureSignature(why && stepClass === "environment" ? `${output}\n${why}` : output),
    ...(progress ? { progress } : {}),
    ...(report ? { tests: { total: report.total, failed: report.failed, failing: report.failing } } : {}),
    ...(programs.length > 0 || python.length > 0 ? { missing: { programs, python } } : {}),
  };
}
