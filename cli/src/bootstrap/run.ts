// One bootstrap of a project, end to end (BOOT.1-BOOT.4): load the policy,
// open the sandbox, run the loop, keep the baseline and the findings, and,
// when asked, persist the proven recipe and raise what policy says to raise.
// The CLI and the floor both call this; nothing here prints.

import { readCiProposal, reportsUploadedAt } from "../services/ci-proposal.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { terafactoryRoot as defaultTerafactoryRoot } from "../adapters/loader.ts";
import { loadConfig, type LoadedConfig } from "../config/config-loader.ts";
import { redactText } from "../harness/redaction.ts";
import { chooseAgentStep } from "../secrets/credential-store.ts";
import { runnerOf } from "../loop/holdout-runners.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { COMMAND_GATE_PREFIX, toolsOf } from "../config/checks.ts";
import { toolchainOf, unrunnableTools } from "../runtime/runner/toolchain.ts";
import { askReadOnly, type ReadOnlyAgent } from "../services/agent-draft.ts";
import type { ConfigChangeActor } from "../services/config-commit.ts";
import { detectChecks, duplicatedLocalChecks } from "../services/detect-checks.ts";
import { findGuidance, fsView, hasNoCode, mapRepository, surveyMarkdown, unsupportedStacksOf } from "../services/repo-survey.ts";
import { shippedSkillDir } from "../stations/skill.ts";
import { persistRecipe } from "./apply.ts";
import { refreshSurveyNotes } from "../services/agent-notes.ts";
import { readDefaultBranchCi, type CiRead } from "./ci-read.ts";
import { ciCoverage } from "../services/ci-pipelines.ts";
import { readBaseline, writeBaseline } from "./baseline.ts";
import { detectHostToolchain } from "./host-toolchain.ts";
import { findingsFrom, mergeFindings, readFindings, writeFindings, type Finding } from "./findings.ts";
import { runBootstrap, type BootstrapResult, type LoopDeps } from "./loop.ts";
import { parseRecipe, recipeDigest } from "./recipe.ts";
import { autoRaise, type RaisedOne, type TrackerTarget } from "./recommend.ts";
import type { AskAgent } from "./repair.ts";
import { openSandbox, type BootstrapSandbox } from "./sandbox.ts";
import type { Sandbox } from "../server/server-config.ts";
import { appendBootstrapEvent, markBootstrapRunning, RUN_HEARTBEAT_MS } from "./stream.ts";
import { isReady, type BootstrapEvent } from "./types.ts";
import { extensions } from "../extension/registry.ts";
import type { Indexer, IndexOutcome } from "../extension/setup.ts";

const MINUTE_MS = 60_000;
// How many failing check names the finished event names, and how much of a reason it keeps.
const CI_NAMES_SHOWN = 10;
const CI_REASON_CHARS = 300;

export interface BootstrapRunOptions {
  readonly root: string;
  readonly terafactoryRoot?: string;
  /** Ask the agent to repair the recipe; false probes the seed and stops. */
  readonly repair: boolean;
  readonly deriveHoldouts: boolean;
  readonly fromConfig: boolean;
  /** Put the proven recipe on the policy branch. */
  readonly write: boolean;
  /** Never run the project's code on this host (the platform). */
  readonly requireSandbox: boolean;
  /** The platform's sandbox the commands run in, on a worker (BOOT.12). */
  readonly platform?: Sandbox;
  readonly base?: string;
  readonly who: ConfigChangeActor;
  readonly trace: string;
  /** Told every event as it is recorded in the bootstrap's own log (BOOT.6), for a live caller. */
  readonly emit?: (event: BootstrapEvent, detail: Record<string, unknown>) => void;
  /** The project's own agent, read-only; absent: no repair. */
  readonly agent?: (root: string) => Promise<ReadOnlyAgent | undefined>;
  readonly tracker?: (root: string) => Promise<TrackerTarget>;
  readonly now?: () => Date;
  /** Test seams: a ready answerer, a sandbox, a config already loaded, and what the repository's CI showed. */
  readonly ciRead?: () => Promise<CiRead>;
  readonly ask?: AskAgent;
  readonly sandbox?: BootstrapSandbox;
  readonly config?: LoadedConfig;
  /** Test seams for a registered extension: how it indexes, and how it proves a project nothing here can run (its own request and answer types). */
  readonly index?: Indexer;
  readonly prove?: unknown;
}

export interface BootstrapRunResult {
  readonly result: BootstrapResult;
  readonly findings: readonly Finding[];
  readonly persisted: { readonly committed: boolean; readonly holdout_runners: readonly string[] } | null;
  readonly raised: readonly RaisedOne[];
  readonly execution: "container" | "host";
  /** Why the recipe was not written, when `write` was asked and it was not. */
  readonly not_written?: string;
  /** What the repository's own CI showed on its default branch, read before the proof. */
  readonly ci: CiRead;
  /** What the repair sessions cost, on the project's (on the platform, the organization's) own model key. */
  readonly cost_usd: number;
  /** What a registered extension indexed of the base revision, where policy asks it to. */
  readonly indexed?: IndexOutcome;
  /** What the extension's proof, without running the project, showed; its own type. */
  readonly proof?: unknown;
}

// Cents of a cent are noise on a bill; four places keep a sum of small sessions honest.
const USD_PLACES = 4;
const roundUsd = (n: number): number => Math.round(n * 10 ** USD_PLACES) / 10 ** USD_PLACES;

/**
 * What the last proof of this repository learned, when that proof converged: its kept recipe, and the seed it was
 * proven from. The kept recipe is trusted only while it is the one its baseline was proven for.
 */
function rememberedOf(root: string): LoopDeps["remembered"] {
  const file = join(runtimeDir(root), "bootstrap", "last-recipe.yaml");
  const baseline = readBaseline(root);
  if (!baseline?.seed_digest || !existsSync(file)) return undefined;
  try {
    const kept = parseRecipe(parseYaml(readFileSync(file, "utf8")));
    return kept.ok && recipeDigest(kept.recipe) === baseline.recipe_digest ? { recipe: kept.recipe, seed_digest: baseline.seed_digest } : undefined;
  } catch {
    // A kept file cut short by a crash says nothing; the seed is what runs.
    return undefined;
  }
}

const surveyOf = (root: string): string => surveyMarkdown(mapRepository(root), findGuidance(root)).split("\n").filter((l) => l.startsWith("- ")).join("\n");

/**
 * Runs one bootstrap and records it: every event goes to the bootstrap's own
 * log, and the log always ends with `bootstrap.finished`, also when the run
 * throws, so a person watching it never waits on a run that has ended.
 */
export async function bootstrapProject(o: BootstrapRunOptions): Promise<BootstrapRunResult> {
  const now = o.now ?? ((): Date => new Date());
  const began = now().getTime();
  markBootstrapRunning(o.root, o.trace, now(), began);
  // Its mark is renewed while it runs, so a floor in another container can tell it is alive (BOOT.12).
  const beat = setInterval(() => markBootstrapRunning(o.root, o.trace, now(), began), RUN_HEARTBEAT_MS);
  beat.unref();
  const spent = { usd: 0 };
  const emit = (event: BootstrapEvent, detail: Record<string, unknown>): void => {
    appendBootstrapEvent(o.root, o.trace, event, detail, now());
    o.emit?.(event, { trace_id: o.trace, ...detail });
  };
  try {
    const out = await bootstrapRecorded(o, emit, now, spent);
    const r = out.result;
    const b = r.baseline;
    emit("bootstrap.finished", {
      state: "finished",
      outcome: r.outcome,
      duration_ms: Math.max(0, now().getTime() - began),
      write: o.write,
      ...(out.persisted ? { persisted: { committed: out.persisted.committed, holdout_runners: [...out.persisted.holdout_runners] } } : {}),
      ...(out.not_written ? { not_written: out.not_written } : {}),
      raised: out.raised.map((x) => ({ id: x.id, ...(x.ticket ? { ticket: x.ticket } : {}) })),
      findings_open: out.findings.filter((f) => f.status === "open").length,
      ...(b ? { baseline: { tests_ran: b.tests_ran, total: b.workspaces.reduce((n, w) => n + (w.tests?.total ?? 0), 0), failing: b.failing_tests.length, flaky: b.flaky_tests.length, ...(b.tests_partial ? { partial: true } : {}) } } : {}),
      first_pass: r.first_pass,
      repairs: r.iterations,
      ci: out.ci.state === "read"
        ? { state: "read", commit: out.ci.commit, passing: out.ci.passing, failing: out.ci.failing.length, failing_names: out.ci.failing.slice(0, CI_NAMES_SHOWN).map((f) => f.name) }
        : { state: "unavailable", reason: out.ci.reason.slice(0, CI_REASON_CHARS) },
      cost_usd: out.cost_usd,
    });
    return out;
  } catch (err) {
    const fm = (err as { failure_mode?: unknown }).failure_mode;
    emit("bootstrap.finished", {
      state: "failed",
      duration_ms: Math.max(0, now().getTime() - began),
      write: o.write,
      raised: [],
      findings_open: 0,
      ...(typeof fm === "string" ? { failure_mode: fm } : {}),
      detail: redactText(err instanceof Error ? err.message : String(err)).slice(0, 500),
      cost_usd: roundUsd(spent.usd),
    });
    throw err;
  } finally {
    clearInterval(beat);
  }
}

async function bootstrapRecorded(o: BootstrapRunOptions, emit: (event: BootstrapEvent, detail: Record<string, unknown>) => void, now: () => Date, spent: { usd: number }): Promise<BootstrapRunResult> {
  const tfRoot = o.terafactoryRoot ?? defaultTerafactoryRoot();
  const config = o.config ?? (await loadConfig(o.root, tfRoot));
  const policy = config.bootstrap;
  const base = o.base ?? config.project.default_base;

  const sandbox = o.sandbox ?? openSandbox({ repoRoot: o.root, runner: config.runner, requireSandbox: o.requireSandbox, ...(o.platform ? { platform: o.platform } : {}) });
  if (o.requireSandbox && sandbox.execution !== "container") {
    // The caller's own sandbox must be a container: a host run is never acceptable here.
    throw Object.assign(new Error("the project's code may not run on this host and no container sandbox is configured"), { failure_mode: "bootstrap.sandbox_unavailable" });
  }
  if (sandbox.execution === "host") emit("bootstrap.host_execution", { detail: "no checks container is configured: the project's commands run on this machine, as its own checks do, with a scrubbed environment" });

  let asked: AskAgent | undefined = o.ask;
  if (!asked && o.repair && policy.repair && o.agent) {
    const agent = await o.agent(o.root);
    if (agent) asked = async (prompt) => {
      let usd = 0;
      const r = await askReadOnly(o.root, "bootstrap", "repair the environment recipe", prompt, agent, (cost) => (usd = cost));
      return { ...r, usd };
    };
  }
  // Said when no agent can repair: on a server with no key saved, the key comes first.
  const noAgentStep = chooseAgentStep(o.root);
  // Every repair session's cost is counted, answered or not: it is the project's (or the organization's) key that paid.
  const inner = asked;
  const ask: AskAgent | undefined = inner ? async (prompt) => {
    const r = await inner(prompt);
    spent.usd += r.usd ?? 0;
    return r;
  } : undefined;

  // The repository's own CI first: it holds the whole suite's result, so when it can be read the
  // sample only has to show that tests run here, and its soft cut applies. An unreadable CI changes nothing else.
  const readCi = o.ciRead ?? ((): Promise<CiRead> => readDefaultBranchCi({ root: o.root, gitHost: config.project.git_host, base, terafactoryRoot: tfRoot }));
  const ci = await readCi();
  const softCutMs = ci.state === "read" ? policy.test_soft_cut_minutes * MINUTE_MS : 0;
  // What an extension indexes comes first: it is what setup can prove where nothing runs.
  let indexedOutcome: IndexOutcome | undefined;
  if (extensions.setup()?.indexes?.(config)) {
    const indexed = await extensions.setup()?.index?.({ root: o.root, base, config, trace: o.trace, ...(o.index ? { seam: o.index } : {}) });
    if (indexed) {
      indexedOutcome = indexed.result;
      emit(indexed.kind as BootstrapEvent, { ...indexed.event });
    }
  }
  const remembered = rememberedOf(o.root);
  const proved = await runBootstrap({
    root: o.root,
    base,
    budget: { maxIterations: policy.max_iterations, maxWallMs: policy.max_wall_minutes * MINUTE_MS },
    probe: { stepTimeoutMs: policy.step_timeout_minutes * MINUTE_MS, testSmokeMs: policy.test_smoke_minutes * MINUTE_MS, testSoftCutMs: softCutMs, execution: sandbox.execution, ...(sandbox.services ? { services: sandbox.services } : {}) },
    session: (worktree, recipe) => sandbox.session(worktree, recipe.system_packages),
    ...(ask ? { ask } : {}),
    noAgentStep,
    deriveHoldouts: o.deriveHoldouts && ask !== undefined,
    skillDir: shippedSkillDir("bootstrap-repair"),
    holdoutSkillDir: shippedSkillDir("bootstrap-holdout"),
    survey: surveyOf(o.root),
    emit,
    ...(o.fromConfig && config.runner.environment ? { start: config.runner.environment } : {}),
    ...(remembered ? { remembered } : {}),
    staticFallback: indexedOutcome !== undefined && indexedOutcome.outcome !== "failed",
    nothingToBuild: indexedOutcome === undefined && hasNoCode(o.root),
  });
  // A project nothing here can run is proven without running it, by what the extension indexed.
  let staticProof: unknown;
  let result = proved;
  if (indexedOutcome && indexedOutcome.outcome !== "failed" && proved.outcome === "unconverged" && proved.recipe.workspaces.length === 0) {
    const proving = await extensions.setup()?.prove?.({ root: o.root, revision: indexedOutcome.revision, config, traceId: o.trace, ...(o.prove ? { seam: o.prove } : {}) });
    if (proving) {
      staticProof = proving.proof;
      emit(proving.kind as BootstrapEvent, { ...proving.event });
      if (proving.proven) result = { ...proved, outcome: "static_proven" };
    }
  }
  // A new project with no code yet is empty, never green, until its walking skeleton merges (FR-GREEN-03).
  if (proved.stopped?.failure_mode === "bootstrap.empty") result = { ...proved, outcome: "empty" };

  // The kept notes' survey is read again from what was just proven: how to check a change narrowly.
  if (isReady(result.outcome)) {
    try {
      refreshSurveyNotes(o.root);
    } catch (err) {
      // A refresh that failed leaves the notes as they were; the proof stands.
      process.stderr.write(`${JSON.stringify({ event: "bootstrap.notes_refresh_failed", detail: err instanceof Error ? err.message.slice(0, 200) : "failed" })}\n`);
    }
  }
  // What was learned is kept locally whatever happens next; only a proven recipe is ever put into policy.
  const dir = join(runtimeDir(o.root), "bootstrap");
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(join(dir, "last-recipe.yaml"), `${stringifyYaml(result.recipe)}`);
  if (result.baseline) writeBaseline(o.root, result.baseline);

  const detected = detectChecks(o.root, base);
  const stacks = mapRepository(o.root).stacks;
  // The CI change setup proposed on the platform (ADR-090 D6), until certification reads every report it names.
  const proposal = readCiProposal(o.root);
  const pending = proposal && Object.keys(proposal.reports).some((g) => !Object.hasOwn(config.certify.ci_reports, g)) ? proposal : null;
  // The tests were sampled, so the whole suite's result is the CI's: read from the default branch, never a reason to stop.
  const host = sandbox.execution === "host" ? await detectHostToolchain(result.recipe) : undefined;
  const fresh = findingsFrom(result, {
    ci,
    ...(host ? { host } : {}),
    noAgentStep,
    duplicatedChecks: duplicatedLocalChecks(detected, config.certify.declared_required_gates),
    ...(pending ? { ciProposal: { proposal: pending, uploaded: reportsUploadedAt(o.root, base, pending) } } : {}),
    unrunnableRequired: unrunnableRequiredChecks(o.root, config),
    // A check no sandbox of the project can run is no check: when none can, the proven recipe's commands are proposed instead.
    configChecks: Object.keys(config.project.commands).filter((name) => unrunnableTools(toolsOf(config.project.commands[name]!.run), toolchainOf(o.root)).length === 0),
    ciSkipped: detected.skipped.map((s) => ({ job: s.job, reason: s.reason })),
    ciCoverage: ciCoverage(o.root),
    detectedHoldout: new Set(stacks.filter((s) => runnerOf(s).command !== null).map((s) => s.dir)),
    unsupported: unsupportedStacksOf(fsView(o.root)),
    security: { sast: config.security.sast, secrets: config.security.secrets, deps: config.security.deps },
    ...(indexedOutcome ? { extension: extensions.setup()?.findingContext?.({ indexed: indexedOutcome, survey: mapRepository(o.root).extension, proof: staticProof, staticProven: result.outcome === "static_proven", root: o.root, config }) } : {}),
    now: now(),
  });
  let findings = mergeFindings(readFindings(o.root).findings, fresh);

  let persisted: BootstrapRunResult["persisted"] = null;
  let notWritten: string | undefined;
  if (o.write) {
    if (result.outcome === "green" || result.outcome === "green_with_baseline") {
      persisted = await persistRecipe(o.root, tfRoot, result.recipe, o.who);
    } else notWritten = `the recipe was not proven (${result.outcome}); it is kept in .terafactory/runtime/bootstrap/last-recipe.yaml and is not put into policy`;
  }

  let raised: readonly RaisedOne[] = [];
  if (policy.recommendations.mode === "auto_raise" && o.tracker) {
    const r = await autoRaise(o.root, findings, policy.recommendations, await o.tracker(o.root));
    findings = r.findings;
    raised = r.raised;
    for (const x of r.raised) if (x.ticket) emit("bootstrap.finding_raised", { id: x.id, ticket: x.ticket });
  }
  writeFindings(o.root, { schema_version: 1, findings });
  return { result, findings, persisted, raised, ci, execution: sandbox.execution, ...(notWritten ? { not_written: redactText(notWritten) } : {}), cost_usd: roundUsd(spent.usd), ...(indexedOutcome ? { indexed: indexedOutcome } : {}), ...(staticProof ? { proof: staticProof } : {}) };
}

/** The required local checks whose programs the project's sandbox will not have, with those programs. */
function unrunnableRequiredChecks(root: string, config: LoadedConfig): readonly { readonly gate: string; readonly tools: readonly string[] }[] {
  const toolchain = toolchainOf(root);
  return config.certify.required_gates.flatMap((gate) => {
    if (!gate.startsWith(COMMAND_GATE_PREFIX)) return [];
    const check = config.project.commands[gate.slice(COMMAND_GATE_PREFIX.length)];
    const tools = check ? unrunnableTools(toolsOf(check.run), toolchain) : [];
    return tools.length > 0 ? [{ gate, tools }] : [];
  });
}
