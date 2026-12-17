// The bootstrap loop (BOOT.1/BOOT.2, docs/bootstrap-loop.md §4): seed, probe,
// judge, repair, until the project's own exit codes converge or a budget
// stops it. Every collaborator is injected (the sandbox, the agent, the
// clock, the worktree), so the loop itself is deterministic and tested with
// recorded answers; the oracle is always a real run of the project.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { baselineFrom, type BootstrapBaseline } from "./baseline.ts";
import { judge } from "./judge.ts";
import { applyPatch, type PatchOp } from "./patch.ts";
import { probeRecipe, type ProbeDeps } from "./probe.ts";
import { recipeDigest, withProvenance, type Recipe, type RecipeWorkspace } from "./recipe.ts";
import { describeOps, proposeHoldouts, proposeRepair, type AskAgent, type RepairAttempt } from "./repair.ts";
import { runnerOf, runnersFor } from "../loop/holdout-runners.ts";
import { mapRepository } from "../services/repo-survey.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { missingPrograms, missingPythonPackages, packagesFor } from "./programs.ts";
import { seedWithNotes } from "./seed.ts";
import { shippedSkillDir } from "../stations/skill.ts";
import { discoveredOf } from "./stream.ts";
import { ownCommand } from "./tools.ts";
import { BootstrapError, isReady, type BootstrapEvent, type BootstrapFailureMode, type BootstrapOutcome, type ProbePurpose, type ProbeResult, type Verdict } from "./types.ts";

// How much of a failing step's output an event carries: enough to see why on a card, no more.
const STEP_TAIL_CHARS = 1_500;
// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

export interface BootstrapBudget {
  /** Repairs after the first probe. */
  readonly maxIterations: number;
  readonly maxWallMs: number;
}

export interface LoopDeps {
  readonly root: string;
  /** The ref the recipe is proven against; the default branch. */
  readonly base: string;
  readonly budget: BootstrapBudget;
  /** Runs the probe's commands: the sandbox's executors and services. */
  readonly probe: Pick<ProbeDeps, "exec" | "execFor" | "services" | "execution" | "stepTimeoutMs" | "testSmokeMs" | "testSoftCutMs" | "baseEnv">;
  /** Executors bound to one probe's worktree (a container attached to it); closed after the probe. */
  readonly session?: (worktree: string, recipe: Recipe) => { readonly execFor?: ProbeDeps["execFor"]; readonly exec?: ProbeDeps["exec"]; readonly refusedHosts?: () => string[]; close(): void };
  /** The repair agent; absent, the loop seeds, probes and judges only. */
  readonly ask?: AskAgent;
  /** What to do to give the project an agent, said when there is none; "choose one in Settings" when absent. */
  readonly noAgentStep?: string;
  readonly skillDir: string;
  /** The skill that derives holdout runners; terafactory's own when absent. */
  readonly holdoutSkillDir?: string;
  /** What setup found of the repository, as lines, for the repair agent. */
  readonly survey: string;
  readonly emit?: (event: BootstrapEvent, detail: Record<string, unknown>) => void;
  readonly now?: () => number;
  /** A worktree of `base` for one probe, and its removal; the default is a `git worktree`. */
  readonly worktree?: { make(): { readonly path: string; remove(): void } };
  /** A recipe to start from instead of the seed (a re-run, or a recipe already persisted). */
  readonly start?: Recipe;
  /**
   * What an earlier proof of this repository learned: its recipe and the digest of the seed it was proven
   * from. Unless the seed has changed, the proof starts from it, so a known fix is not rediscovered every time; when
   * the seed has changed, only its system packages are carried over, which are additions and cannot make a seed wrong.
   */
  readonly remembered?: { readonly recipe: Recipe; readonly seed_digest: string };
  /** Ask the agent for holdout runners where the detectors have none (needs `ask`); off for a probe-only run. */
  readonly deriveHoldouts?: boolean;
  /** An extension indexed the project: with no workspace to run, it is proven statically instead of repaired. */
  readonly staticFallback?: boolean;
  /** The repository has no code yet: with nothing to run, no agent is asked to repair it (FR-GREEN-03). */
  readonly nothingToBuild?: boolean;
}

// What a failed build of an untested service keeps of its output for its finding.
const BUILT_TAIL_CHARS = 2_000;

/** One untested service's build, as setup proved it after the recipe. */
export interface BuiltOnly {
  readonly dir: string;
  readonly stack: string;
  readonly install?: string;
  readonly build: string;
  readonly ok: boolean;
  /** The failing step's last output; empty when it passed. */
  readonly tail: string;
}

export interface BootstrapResult {
  readonly outcome: BootstrapOutcome;
  /** Whether the first probe of the seeded recipe converged with no repair: "works first time". */
  readonly first_pass: boolean;
  readonly recipe: Recipe;
  readonly verdict: Verdict;
  readonly probe: ProbeResult;
  readonly baseline: BootstrapBaseline | null;
  readonly iterations: number;
  readonly attempts: readonly RepairAttempt[];
  /** Why the loop stopped when it did not converge. */
  readonly stopped?: { readonly failure_mode: BootstrapFailureMode; readonly detail: string };
  readonly seeded: { readonly uncovered: readonly string[] };
  /** The builds of services with no tests, proven after the recipe: passed ones are proposed as their checks, failed ones are findings. */
  readonly built: readonly BuiltOnly[];
  /** What this proof carried over from the last one: its whole recipe, or only its system packages. */
  readonly remembered?: "recipe" | "packages";
  /** The digest of the seed this proof began from, kept with the baseline so the next proof can tell whether the repository's files moved. */
  readonly seed_digest: string;
  /** Workspaces whose holdout runner was proposed but whose canary did not pass, so it was left out. */
  readonly unverified_holdouts: readonly string[];
  readonly base_revision: string;
}

// Fetching submodules can take far longer than a local git read.
const SUBMODULE_TIMEOUT_MS = 10 * 60_000;
const git = (cwd: string, args: readonly string[], timeout = GIT_TIMEOUT_MS) => spawnSync("git", args, { cwd, encoding: "utf8", timeout });

/** The base's revision, or "unknown" outside a repository. */
export function revisionOf(root: string, ref: string): string {
  const r = git(root, ["rev-parse", ref]);
  return r.status === 0 ? r.stdout.trim() : "unknown";
}

/**
 * A throwaway worktree of `ref`, so a probe tests what is committed and never
 * touches the person's tree. It sits under the project's runtime folder, not
 * the OS temp folder: on the platform that is on the data volume a sandbox
 * mounts, where a temp folder of the worker's own container is not.
 */
export function gitWorktree(root: string, ref: string): { make(): { readonly path: string; remove(): void } } {
  return {
    make() {
      const worktrees = join(runtimeDir(root), "bootstrap", "worktrees");
      mkdirSync(worktrees, { recursive: true });
      const parent = mkdtempSync(join(worktrees, "w-"));
      const path = join(parent, "w");
      const added = git(root, ["worktree", "add", "--detach", path, ref]);
      if (added.status !== 0) {
        rmSync(parent, { recursive: true, force: true });
        throw new BootstrapError(`could not make a worktree of ${ref}: ${added.stderr.trim().split("\n")[0] ?? "git failed"}`, "bootstrap.workspace_failed");
      }
      mkdirSync(path, { recursive: true });
      // A repository that vendors code as submodules is not buildable without them; best effort, a project without them goes on.
      if (existsSync(join(path, ".gitmodules"))) git(path, ["submodule", "update", "--init", "--recursive", "--depth", "1"], SUBMODULE_TIMEOUT_MS);
      return {
        path,
        remove() {
          git(root, ["worktree", "remove", "--force", path]);
          rmSync(parent, { recursive: true, force: true });
        },
      };
    },
  };
}

// Patch operations that change the sandbox the project runs in: no effect on a proof that runs on this machine.
const SANDBOX_ONLY_OPS: ReadonlySet<string> = new Set(["add_system_package", "set_image", "add_service"]);

/**
 * What a failing run says is missing, for the ones this knows how to add:
 * system packages for programs not found, and pip packages for modules not
 * importable (or named by the output's own "pip install X"). Null when there
 * is nothing new to add, which is also what stops it repeating itself.
 */
function knownToolRepair(recipe: Recipe, verdict: Verdict): { readonly recipe: Recipe; readonly ops: readonly PatchOp[]; readonly programs: readonly string[] } | null {
  const programs = [...new Set(verdict.broken.flatMap((s) => s.missing?.programs ?? missingPrograms(s.output_tail)))];
  const ops: PatchOp[] = packagesFor(programs).packages.filter((p) => !recipe.system_packages.includes(p)).map((p): PatchOp => ({ op: "add_system_package", package: p }));
  // Python packages go into the failing workspace's install, so they are there for its test step.
  const wanted = new Map<string, string[]>();
  for (const step of verdict.broken) {
    for (const pkg of step.missing?.python ?? missingPythonPackages(step.output_tail)) {
      const ws = recipe.workspaces.find((w) => w.dir === step.workspace);
      if (ws && !(ws.install?.run ?? "").includes(pkg)) wanted.set(ws.dir, [...new Set([...(wanted.get(ws.dir) ?? []), pkg])]);
    }
  }
  for (const [dir, pkgs] of wanted) {
    const ws = recipe.workspaces.find((w) => w.dir === dir)!;
    const line = `python3 -m pip install --quiet --user ${pkgs.join(" ")}`;
    ops.push({ op: "set_command", workspace: dir, step: "install", run: ws.install ? `${ws.install.run}\n${line}` : line, ...(ws.install?.dir ? { dir: ws.install.dir } : {}) });
  }
  if (ops.length === 0) return null;
  const applied = applyPatch(recipe, ops);
  return applied.ok ? { recipe: applied.recipe, ops, programs: [...programs, ...[...wanted.values()].flat()] } : null;
}

/** The failing steps a repair is meant to fix, as a person reads them on the floor. */
function addressing(v: Verdict): { readonly workspace: string; readonly step: string; readonly class: string; readonly signature: string | null }[] {
  return v.broken.map((s) => ({ workspace: s.workspace, step: s.step, class: s.class, signature: s.signature }));
}

/** The steps and signatures that failed, as one comparable string: equal across two probes means nothing was gained. */
function failureFingerprint(v: Verdict): string {
  return v.broken.map((s) => `${s.workspace}:${s.step}:${s.class}:${s.signature ?? ""}`).sort().join("|");
}

/**
 * Seeds a recipe, proves it by running it, and repairs it until it
 * converges or a budget stops it. Never throws for a project's own failure;
 * a BootstrapError is for the sandbox or the worktree being unavailable.
 */
export async function runBootstrap(deps: LoopDeps): Promise<BootstrapResult> {
  const now = deps.now ?? Date.now;
  const began = now();
  const emit = deps.emit ?? (() => undefined);
  const wt = deps.worktree ?? gitWorktree(deps.root, deps.base);
  const baseRevision = revisionOf(deps.root, deps.base);
  const seeded = deps.start ? { recipe: deps.start, uncovered: [] as string[], covered_by_root: [] as string[], build_only: [] as RecipeWorkspace[] } : seedWithNotes(deps.root);
  const seedDigest = recipeDigest(seeded.recipe);
  let recipe = seeded.recipe;
  let remembered: BootstrapResult["remembered"];
  if (!deps.start && deps.remembered) {
    if (deps.remembered.seed_digest === seedDigest) {
      recipe = deps.remembered.recipe;
      remembered = "recipe";
    } else {
      const carried = deps.remembered.recipe.system_packages.filter((p) => !recipe.system_packages.includes(p));
      if (carried.length > 0) {
        recipe = { ...recipe, system_packages: [...recipe.system_packages, ...carried].sort() };
        remembered = "packages";
      }
    }
  }
  emit("bootstrap.started", { base_revision: baseRevision, workspaces: recipe.workspaces.length, derived_by: deps.start ? "start" : "seed", ...(remembered ? { remembered } : {}), execution: deps.probe.execution ?? "host", repair: deps.ask !== undefined, max_iterations: deps.budget.maxIterations, max_wall_minutes: Math.round(deps.budget.maxWallMs / 60_000), test_smoke_minutes: Math.round((deps.probe.testSmokeMs ?? 0) / 60_000), test_soft_cut_minutes: Math.round((deps.probe.testSoftCutMs ?? 0) / 60_000) });
  emit("bootstrap.discovered", { ...discoveredOf(recipe), uncovered: seeded.uncovered });

  const attempts: RepairAttempt[] = [];
  let iterations = 0;
  let usedAgent = false;
  let stopped: BootstrapResult["stopped"];

  // One probe of `r` in a fresh worktree of the base, in the sandbox's session for it; each step is told as it starts and ends.
  const probeIn = async (r: Recipe, extra: Partial<ProbeDeps> = {}, purpose: ProbePurpose = "probe"): Promise<ProbeResult> => {
    const tree = wt.make();
    const session = deps.session?.(tree.path, r);
    const onStep: ProbeDeps["onStep"] = (e) => e.phase === "started"
      ? emit("bootstrap.step_started", { iteration: iterations, purpose, workspace: e.workspace, step: e.step, run: ownCommand(e.run).slice(0, 200) })
      : e.phase === "progress"
        ? emit("bootstrap.step_progress", { iteration: iterations, purpose, workspace: e.workspace, step: e.step, done: e.progress.done, unit: e.progress.unit, elapsed_ms: e.elapsed_ms })
        : emit("bootstrap.step_finished", { iteration: iterations, purpose, workspace: e.probe.workspace, step: e.probe.step, class: e.probe.class, exit_code: e.probe.exit_code, duration_ms: e.probe.duration_ms, signature: e.probe.signature, ...(e.probe.tests ? { tests: { total: e.probe.tests.total, failed: e.probe.tests.failed } } : {}), ...(e.probe.progress ? { progress: e.probe.progress } : {}), ...(e.probe.class !== "pass" && e.probe.class !== "skipped" ? { tail: e.probe.output_tail.slice(-STEP_TAIL_CHARS) } : {}) });
    try {
      // The inspection's runners are proven on the whole probe only: a repair or flaky check does not re-prove them.
      const detectedCanaries = purpose === "probe" ? runnersFor(mapRepository(deps.root).stacks).flatMap((d) => (d.command && d.runner ? [{ dir: d.dir, runner: d.runner, run: d.command.run }] : [])) : [];
      const probed = await probeRecipe(r, tree.path, { ...deps.probe, ...(session?.execFor ? { execFor: session.execFor } : {}), ...(session?.exec ? { exec: session.exec } : {}), ...(detectedCanaries.length > 0 ? { detectedCanaries } : {}), onStep, ...extra });
      // Read before the session closes and its proxy goes: the hosts the sandbox refused are part of what the probe showed.
      const refused = session?.refusedHosts?.() ?? [];
      return refused.length > 0 ? { ...probed, egress_refused: refused } : probed;
    } finally {
      session?.close();
      tree.remove();
    }
  };
  const runProbe = (): Promise<ProbeResult> => probeIn(recipe);

  let probe = await runProbe();
  let verdict = judge(recipe, probe);
  // A kept recipe that no longer works is a cache gone stale, not a failure to repair: it is dropped and the seed proven in
  // its place, with the packages it had learned. What only a person can supply would stop the seed too, so that is not retried.
  if (remembered === "recipe" && !isReady(verdict.outcome) && verdict.outcome !== "needs_input") {
    emit("bootstrap.probe_result", { iteration: 0, outcome: verdict.outcome, reasons: [`the recipe kept from the last proof no longer works, so the repository is proven from its files again: ${verdict.reasons[0] ?? verdict.outcome}`] });
    const carried = deps.remembered!.recipe.system_packages.filter((p) => !seeded.recipe.system_packages.includes(p));
    recipe = carried.length > 0 ? { ...seeded.recipe, system_packages: [...seeded.recipe.system_packages, ...carried].sort() } : seeded.recipe;
    remembered = carried.length > 0 ? "packages" : undefined;
    probe = await runProbe();
    verdict = judge(recipe, probe);
  }
  const firstPass = isReady(verdict.outcome);
  emit("bootstrap.probe_result", { iteration: 0, outcome: verdict.outcome, reasons: verdict.reasons });
  // No agent can add what runs the project's programs here: that is another system's job, so it is not asked to try.
  if (deps.staticFallback && recipe.workspaces.length === 0 && !isReady(verdict.outcome)) {
    stopped = { failure_mode: "bootstrap.static_only", detail: "nothing here builds or runs the project's programs, so it is proven from its index and a syntax check" };
  }
  // A repository with no code yet has nothing to repair: its first story, the walking skeleton, adds what runs.
  if (!stopped && deps.nothingToBuild && recipe.workspaces.length === 0 && !isReady(verdict.outcome)) {
    stopped = { failure_mode: "bootstrap.empty", detail: "the repository has no code yet: the walking skeleton, the first story planned from its description, adds it" };
  }

  while (!stopped && !isReady(verdict.outcome) && verdict.outcome !== "needs_input") {
    // Without an agent only the known-tool repair is available; what it cannot fix stops the loop below.
    if (!deps.ask && !(deps.probe.execution === "container" && knownToolRepair(recipe, verdict))) {
      stopped = { failure_mode: "bootstrap.no_repair_agent", detail: `no agent is chosen to repair the recipe; ${deps.noAgentStep ?? "choose one in Settings"}, or edit runner.environment by hand` };
      break;
    }
    if (iterations >= deps.budget.maxIterations) {
      stopped = { failure_mode: "bootstrap.budget_exhausted", detail: `${iterations} repairs did not converge` };
      break;
    }
    if (now() - began >= deps.budget.maxWallMs) {
      stopped = { failure_mode: "bootstrap.budget_exhausted", detail: `the ${Math.round(deps.budget.maxWallMs / 60_000)} minute limit was reached` };
      break;
    }
    iterations += 1;
    const before = failureFingerprint(verdict);
    // A program the project calls that the image lacks, with a package this knows: one more system package, no agent needed.
    // Only in a container, where a package can be added; on this machine the person installs it.
    const known = deps.probe.execution === "container" ? knownToolRepair(recipe, verdict) : null;
    if (known) {
      emit("bootstrap.repair_proposed", { iteration: iterations, source: "known_tool", ops: describeOps(known.ops), programs: known.programs, addressing: addressing(verdict) });
      recipe = known.recipe;
      emit("bootstrap.repair_applied", { iteration: iterations, stage: "repair", source: "known_tool", ops: describeOps(known.ops) });
      probe = await runProbe();
      verdict = judge(recipe, probe);
      emit("bootstrap.probe_result", { iteration: iterations, outcome: verdict.outcome, reasons: verdict.reasons });
      attempts.push({ iteration: iterations, ops: describeOps(known.ops), result: isReady(verdict.outcome) ? `converged (${verdict.outcome})` : failureFingerprint(verdict) !== before ? "failed differently" : "same failure" });
      continue;
    }
    if (!deps.ask) {
      stopped = { failure_mode: "bootstrap.no_repair_agent", detail: `no agent is chosen to repair the recipe; ${deps.noAgentStep ?? "choose one in Settings"}, or edit runner.environment by hand` };
      break;
    }
    const proposal = await proposeRepair(deps.skillDir, { recipe, verdict, history: attempts, survey: deps.survey }, deps.ask!);
    usedAgent = true;
    if (!proposal.ok) {
      emit("bootstrap.repair_refused", { iteration: iterations, stage: "repair", kind: proposal.kind, problems: proposal.problems });
      attempts.push({ iteration: iterations, ops: [], result: `${proposal.kind}: ${proposal.problems[0] ?? ""}`.slice(0, 200) });
      // An agent that cannot answer at all is not asked again; a malformed or refused answer costs one iteration.
      if (proposal.kind === "agent_failed") {
        stopped = { failure_mode: "bootstrap.no_repair_agent", detail: proposal.problems[0] ?? "the agent did not answer" };
        break;
      }
      continue;
    }
    emit("bootstrap.repair_proposed", { iteration: iterations, source: "agent", ops: describeOps(proposal.ops), addressing: addressing(verdict) });
    // On this machine there is no image to add a package to and no service to start: those ops would do nothing, so they are refused and the answer says so.
    const usable = deps.probe.execution === "container" ? proposal.ops : proposal.ops.filter((o) => !SANDBOX_ONLY_OPS.has(o.op));
    if (usable.length < proposal.ops.length) {
      const refused = proposal.ops.filter((o) => SANDBOX_ONLY_OPS.has(o.op)).map((o) => o.op);
      const why = `${[...new Set(refused)].join(", ")} change the sandbox image and do nothing where the project runs on this machine itself; install the program on the machine, or use a sandbox`;
      emit("bootstrap.repair_refused", { iteration: iterations, stage: "repair", kind: "refused", problems: [why] });
      if (usable.length === 0) {
        attempts.push({ iteration: iterations, ops: describeOps(proposal.ops), result: `refused: ${why}`.slice(0, 200) });
        continue;
      }
    }
    const applied = applyPatch(recipe, usable);
    if (!applied.ok) {
      emit("bootstrap.repair_refused", { iteration: iterations, stage: "repair", kind: applied.kind, problems: applied.problems });
      attempts.push({ iteration: iterations, ops: describeOps(usable), result: `${applied.kind}: ${applied.problems[0] ?? ""}`.slice(0, 200) });
      continue;
    }
    if (recipeDigest(applied.recipe) === recipeDigest(recipe)) {
      attempts.push({ iteration: iterations, ops: describeOps(usable), result: "no change to the recipe" });
      // The same answer to the same failure twice: nothing more to try.
      if (attempts.filter((a) => a.result === "no change to the recipe").length >= 2) {
        stopped = { failure_mode: "bootstrap.no_progress", detail: "the agent proposed no change twice" };
        break;
      }
      continue;
    }
    recipe = applied.recipe;
    emit("bootstrap.repair_applied", { iteration: iterations, stage: "repair", source: "agent", ops: describeOps(usable) });
    probe = await runProbe();
    verdict = judge(recipe, probe);
    emit("bootstrap.probe_result", { iteration: iterations, outcome: verdict.outcome, reasons: verdict.reasons });
    const progressed = failureFingerprint(verdict) !== before;
    attempts.push({ iteration: iterations, ops: describeOps(usable), result: isReady(verdict.outcome) ? `converged (${verdict.outcome})` : progressed ? "failed differently" : "same failure" });
    // The same failure again after a recipe change that should have mattered is no progress.
    if (!isReady(verdict.outcome) && !progressed && attempts.length >= 2 && attempts.slice(-2).every((a) => a.result === "same failure")) {
      stopped = { failure_mode: "bootstrap.no_progress", detail: "the same failure twice after a change to the recipe" };
      break;
    }
  }

  // Holdout runners for the workspaces that tested green and have none the detectors know: proposed, then proven by a canary.
  if (isReady(verdict.outcome) && deps.ask && deps.deriveHoldouts) {
    const stacks = mapRepository(deps.root).stacks;
    const missing = recipe.workspaces.filter((w) => w.test && !w.holdout
      && probe.workspaces.find((p) => p.dir === w.dir)?.steps.some((s) => s.step === "test" && (s.class === "pass" || s.class === "tests_failed"))
      && !stacks.filter((s) => s.dir === w.dir).some((s) => runnerOf(s).command !== null));
    if (missing.length > 0) {
      const asked = await proposeHoldouts(deps.holdoutSkillDir ?? shippedSkillDir("bootstrap-holdout"), { recipe, workspaces: missing.map((w) => ({ dir: w.dir, stack: w.stack, test: w.test!.run })), survey: deps.survey }, deps.ask);
      usedAgent = true;
      if (asked.ok) {
        const applied = applyPatch(recipe, asked.ops);
        if (applied.ok) {
          recipe = applied.recipe;
          emit("bootstrap.repair_applied", { iteration: iterations, stage: "holdout", source: "agent", ops: describeOps(asked.ops) });
          // Install, then the canary through each proposed runner; the test steps are not run again.
          const canaries = await probeIn({ ...recipe, workspaces: recipe.workspaces.filter((w) => w.holdout?.canary) }, { only: ["install", "build", "holdout_canary"] }, "canary");
          probe = { ...probe, workspaces: probe.workspaces.map((p) => ({ ...p, steps: [...p.steps.filter((s) => s.step !== "holdout_canary"), ...(canaries.workspaces.find((c) => c.dir === p.dir)?.steps.filter((s) => s.step === "holdout_canary") ?? [])] })) };
        } else emit("bootstrap.repair_refused", { iteration: iterations, stage: "holdout", kind: applied.kind, problems: applied.problems });
      } else emit("bootstrap.repair_refused", { iteration: iterations, stage: "holdout", kind: asked.kind, problems: asked.problems });
    }
  }

  // A holdout runner is trusted only when its canary ran through it and passed; otherwise it is left out, never persisted unproven.
  const unverified: string[] = [];
  if (isReady(verdict.outcome)) {
    recipe = {
      ...recipe,
      workspaces: recipe.workspaces.map((w) => {
        if (!w.holdout) return w;
        const canary = probe.workspaces.find((p) => p.dir === w.dir)?.steps.find((s) => s.step === "holdout_canary");
        if (canary?.class === "pass") return w;
        unverified.push(w.dir);
        const without: { -readonly [K in keyof RecipeWorkspace]: RecipeWorkspace[K] } = { ...w };
        delete without.holdout;
        return without;
      }),
    };
  }

  // A recipe carried over whole keeps what produced it: it was proven once, and may have had an agent's repair in it.
  const carried = remembered === "recipe" ? (deps.remembered!.recipe.provenance?.derived_by ?? "mixed") : undefined;
  const derivedBy = deps.start ? (usedAgent ? "mixed" : "seed") : usedAgent ? (carried ? "mixed" : "agent") : carried ?? "seed";
  recipe = withProvenance(recipe, { derived_by: derivedBy, iterations, base_revision: baseRevision });

  let baseline: BootstrapBaseline | null = null;
  let built: BuiltOnly[] = [];
  if (isReady(verdict.outcome)) {
    // Which tests answered differently on a second run of the same commit: flaky, never failing. A sample cut at its limit is not run twice.
    const sampled = probe.workspaces.some((w) => w.steps.some((s) => s.class === "unfinished"));
    const flaky = sampled ? [] : await flakyTests(recipe, probe, probeIn);
    baseline = baselineFrom({ outcome: verdict.outcome, probe, base_revision: baseRevision, recipe_digest: recipe.provenance!.recipe_digest!, seed_digest: seedDigest, flaky, now: new Date(now()) });
    // Each untested service's build, apart from the recipe: what it says never changes the outcome or the baseline.
    if (seeded.build_only.length > 0) {
      const builds = await probeIn({ ...recipe, workspaces: seeded.build_only }, { only: ["install", "build"] }, "build_check");
      built = seeded.build_only.map((w) => {
        const steps = builds.workspaces.find((p) => p.dir === w.dir)?.steps ?? [];
        const failed = steps.find((st) => st.class !== "pass");
        return { dir: w.dir, stack: w.stack, ...(w.install ? { install: w.install.run } : {}), build: w.build!.run, ok: steps.length > 0 && failed === undefined, tail: failed?.output_tail.slice(-BUILT_TAIL_CHARS) ?? "" };
      });
    }
    emit("bootstrap.converged", { outcome: verdict.outcome, iterations, recipe_digest: recipe.provenance!.recipe_digest });
  } else {
    emit("bootstrap.unconverged", { outcome: verdict.outcome, iterations, ...(stopped ? { failure_mode: stopped.failure_mode, detail: stopped.detail } : {}), reasons: verdict.reasons, blockers: verdict.blockers });
  }
  return { outcome: verdict.outcome, first_pass: firstPass, recipe, verdict, probe, baseline, iterations, attempts, ...(stopped ? { stopped } : {}), seeded: { uncovered: seeded.uncovered }, built, ...(remembered ? { remembered } : {}), seed_digest: seedDigest, unverified_holdouts: unverified, base_revision: baseRevision };
}

/** The test steps run once more on the same commit: tests (or whole steps, without a report) that disagree with the first run. */
async function flakyTests(recipe: Recipe, first: ProbeResult, probeIn: (r: Recipe, extra?: Partial<ProbeDeps>, purpose?: ProbePurpose) => Promise<ProbeResult>): Promise<string[]> {
  const testing = recipe.workspaces.filter((w) => w.test && first.workspaces.find((p) => p.dir === w.dir)?.steps.some((s) => s.step === "test" && (s.class === "pass" || s.class === "tests_failed")));
  if (testing.length === 0) return [];
  const second = await probeIn({ ...recipe, workspaces: testing }, {}, "flaky_check");
  const flaky = new Set<string>();
  for (const w of second.workspaces) {
    const a = first.workspaces.find((x) => x.dir === w.dir)?.steps.find((s) => s.step === "test");
    const b = w.steps.find((s) => s.step === "test");
    if (!a || !b) continue;
    if (a.tests && b.tests) {
      const names = new Set([...a.tests.failing, ...b.tests.failing]);
      for (const n of names) if (a.tests.failing.includes(n) !== b.tests.failing.includes(n)) flaky.add(`${w.dir} :: ${n}`);
    } else if (a.class !== b.class) flaky.add(`${w.dir} :: test step`);
  }
  return [...flaky].sort();
}
