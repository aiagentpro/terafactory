// A bootstrap as an event stream (BOOT.6, docs/bootstrap-loop.md §12): every
// event a bootstrap emits is appended to a validated, hash-chained log of its
// own, and what a person sees of it, on the floor or in the terminal, is a
// projection of that log (ADR-051). A bootstrap is not a run, so it keeps its
// own logs under runtime/bootstrap/runs/<trace_id>/ and the run registry,
// `status` and the audit chain of runs are not touched by it.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { appendEvent, readEventLog } from "../loop/event-log.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { newUlid } from "../runtime/ulid.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { Recipe } from "./recipe.ts";
import { ownCommand } from "./tools.ts";
import type { BootstrapEvent, BootstrapOutcome, ExecutionKind, ProbePurpose, StepClass, StepName } from "./types.ts";

const EVENTS_FILE = "events.jsonl";
// Commands are shown on one line; a person reads the start of it.
const COMMAND_CHARS = 200;

const runsDir = (root: string): string => join(runtimeDir(root), "bootstrap", "runs");

/** Where one bootstrap's events are kept. */
export function bootstrapLogPath(root: string, trace: string): string {
  return join(runsDir(root), trace, EVENTS_FILE);
}

/** Appends one bootstrap event to its log; the trace is the envelope's, never the payload's. Throws InvalidEventError for a payload its schema refuses. */
export function appendBootstrapEvent(root: string, trace: string, event: BootstrapEvent, detail: Readonly<Record<string, unknown>>, now: Date = new Date()): EventEnvelope {
  const payload = Object.fromEntries(Object.entries(detail).filter(([k]) => k !== "trace_id"));
  return appendEvent(bootstrapLogPath(root, trace), {
    schema_version: 1,
    event_id: newUlid({ now: () => now.getTime() }),
    ts: now.toISOString(),
    trace_id: trace,
    run_id: trace,
    unit_id: null,
    actor: { kind: "system", id: "bootstrap" },
    type: event,
    payload,
  });
}

/** The trace of the newest bootstrap with a log, or null. Trace ids begin with their time, so the largest is the newest. */
export function latestBootstrapTrace(root: string): string | null {
  const dir = runsDir(root);
  if (!existsSync(dir)) return null;
  const traces = readdirSync(dir).filter((t) => existsSync(join(dir, t, EVENTS_FILE))).sort();
  return traces.at(-1) ?? null;
}

/** One bootstrap's events, oldest first. */
export function readBootstrapLog(root: string, trace: string): EventEnvelope[] {
  return readEventLog(bootstrapLogPath(root, trace));
}

/** Changes whenever the newest bootstrap's log gains an event: what a live view watches. */
export function bootstrapSignature(root: string): string {
  const trace = latestBootstrapTrace(root);
  if (!trace) return "-";
  const st = statSync(bootstrapLogPath(root, trace));
  return `${trace}:${st.size}:${st.mtimeMs}`;
}

export interface DiscoveredWorkspace {
  readonly dir: string;
  readonly stack: string;
  readonly image?: string;
  readonly install?: string;
  readonly build?: string;
  readonly test?: string;
  readonly holdout: boolean;
}

/** What a recipe says about a repository before anything runs: what the seed read, as a person reads it. Names only, never a value. */
export interface Discovered {
  readonly workspaces: readonly DiscoveredWorkspace[];
  readonly toolchains: readonly { readonly name: string; readonly version: string; readonly source?: string }[];
  readonly services: readonly { readonly name: string; readonly image: string }[];
  readonly system_packages: readonly string[];
  readonly env: readonly { readonly name: string; readonly kind: string }[];
}

const firstLine = (run: string | undefined): string | undefined => (run === undefined ? undefined : ownCommand(run).slice(0, COMMAND_CHARS));

export function discoveredOf(recipe: Recipe): Discovered {
  return {
    workspaces: recipe.workspaces.map((w) => ({
      dir: w.dir,
      stack: w.stack,
      ...(w.image ? { image: w.image } : {}),
      ...(w.install ? { install: firstLine(w.install.run)! } : {}),
      ...(w.build ? { build: firstLine(w.build.run)! } : {}),
      ...(w.test ? { test: firstLine(w.test.run)! } : {}),
      holdout: w.holdout !== undefined,
    })),
    toolchains: recipe.toolchains.map((t) => ({ name: t.name, version: t.version, ...(t.source ? { source: t.source } : {}) })),
    services: recipe.services.map((s) => ({ name: s.name, image: s.image })),
    system_packages: [...recipe.system_packages],
    env: Object.entries(recipe.env).map(([name, spec]) => ({ name, kind: spec.kind })),
  };
}

/** A step as the live view shows it: not started, running, or how it ended. */
export type LiveStepState = "pending" | "running" | StepClass;

export interface LiveStep {
  readonly step: StepName;
  readonly state: LiveStepState;
  readonly run?: string;
  readonly duration_ms?: number;
  readonly started_at?: string;
  readonly tests?: { readonly total: number; readonly failed: number };
  /** How far a running (or sampled) test step had got, as the runner printed it. */
  readonly progress?: { readonly done: number; readonly unit: "files" | "packages" | "percent" };
  readonly signature?: string | null;
  readonly tail?: string;
}

export interface LiveLane {
  readonly dir: string;
  readonly stack: string;
  /** The steps of the latest probe of the recipe, in order. */
  readonly steps: readonly LiveStep[];
  /** The checks after convergence: the tests run a second time, a holdout runner's canary. */
  readonly checks: readonly (LiveStep & { readonly purpose: ProbePurpose })[];
}

export interface LiveRepair {
  readonly iteration: number;
  readonly stage: "repair" | "holdout";
  readonly source: "known_tool" | "agent" | null;
  readonly ops: readonly string[];
  /** The failing steps it was meant to fix. */
  readonly addressing: readonly { readonly workspace: string; readonly step: string; readonly class: string; readonly signature: string | null }[];
  readonly status: "proposed" | "applied" | "refused";
  readonly problems?: readonly string[];
  /** What the probe after it showed. */
  readonly result?: BootstrapOutcome;
}

export interface LiveFinished {
  readonly state: "finished" | "failed";
  readonly outcome?: BootstrapOutcome;
  readonly duration_ms: number;
  readonly write: boolean;
  readonly persisted?: { readonly committed: boolean; readonly holdout_runners: readonly string[] };
  readonly not_written?: string;
  readonly raised: readonly { readonly id: string; readonly ticket?: string }[];
  readonly findings_open: number;
  readonly baseline?: { readonly tests_ran: boolean; readonly total: number; readonly failing: number; readonly flaky: number; readonly partial?: boolean };
  /** Whether the first probe converged with no repair, and how many repairs were applied. */
  readonly first_pass?: boolean;
  readonly repairs?: number;
  /** What the repository's own CI showed on its default branch at the end of a converged proof. */
  readonly ci?: { readonly state: "read" | "unavailable"; readonly commit?: string; readonly passing?: number; readonly failing?: number; readonly failing_names?: readonly string[]; readonly reason?: string };
  readonly failure_mode?: string;
  readonly detail?: string;
  readonly cost_usd?: number;
}

/** Everything a person sees of one bootstrap, folded from its log. */
export interface BootstrapLive {
  readonly trace_id: string;
  readonly started_at: string;
  readonly last_at: string;
  readonly base_revision: string | null;
  readonly execution: ExecutionKind | null;
  readonly repair: boolean;
  readonly max_iterations: number | null;
  readonly max_wall_minutes: number | null;
  /** The sample limit for a test step, in minutes; 0 or null: tests run to the step limit. */
  readonly test_smoke_minutes?: number | null;
  /** The soft cut within the sample, when the repository's CI was read; 0 or null: none. */
  readonly test_soft_cut_minutes?: number | null;
  readonly discovered: (Discovered & { readonly uncovered: readonly string[] }) | null;
  /** What a registered extension recorded, by its event name: the latest payload of each (ADR-121 D5). */
  readonly extension?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** The repair round the loop is on: 0 is the first probe of the seed. */
  readonly iteration: number;
  /** What it is doing now, from the latest event. */
  readonly phase: "reading" | "probing" | "repairing" | "flaky_check" | "canary" | "build_check" | "recording" | "done";
  readonly lanes: readonly LiveLane[];
  readonly probes: readonly { readonly iteration: number; readonly outcome: BootstrapOutcome; readonly reasons: readonly string[] }[];
  readonly repairs: readonly LiveRepair[];
  readonly converged: { readonly outcome: BootstrapOutcome; readonly recipe_digest: string } | null;
  readonly unconverged: { readonly outcome: BootstrapOutcome; readonly failure_mode?: string; readonly detail?: string; readonly reasons: readonly string[]; readonly blockers: readonly { readonly name: string; readonly why: string }[] } | null;
  readonly finished: LiveFinished | null;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const STEP_ORDER: readonly StepName[] = ["install", "build", "test"];

function plannedSteps(w: DiscoveredWorkspace): LiveStep[] {
  return STEP_ORDER.filter((s) => w[s as "install" | "build" | "test"] !== undefined).map((s) => ({ step: s, state: "pending" as const, run: w[s as "install" | "build" | "test"]! }));
}

/** Folds one bootstrap's events into what a person sees; deterministic for the same log. */
export function projectBootstrap(events: readonly EventEnvelope[]): BootstrapLive | null {
  const first = events[0];
  if (!first) return null;
  const live: Mutable<BootstrapLive> = {
    trace_id: first.trace_id, started_at: first.ts, last_at: first.ts, base_revision: null, execution: null, repair: false, max_iterations: null, max_wall_minutes: null, test_smoke_minutes: null,
    discovered: null, iteration: 0, phase: "reading", lanes: [], probes: [], repairs: [], converged: null, unconverged: null, finished: null,
  };
  const lanes = new Map<string, { dir: string; stack: string; steps: LiveStep[]; checks: (LiveStep & { purpose: ProbePurpose })[]; iteration: number }>();
  const repairs: Mutable<LiveRepair>[] = [];
  const probes: { iteration: number; outcome: BootstrapOutcome; reasons: readonly string[] }[] = [];
  const lane = (dir: string): { dir: string; stack: string; steps: LiveStep[]; checks: (LiveStep & { purpose: ProbePurpose })[]; iteration: number } => {
    let l = lanes.get(dir);
    if (!l) {
      l = { dir, stack: "unknown", steps: [], checks: [], iteration: 0 };
      lanes.set(dir, l);
    }
    return l;
  };
  for (const e of events) {
    const p = e.payload as Record<string, unknown>;
    live.last_at = e.ts;
    switch (e.type as BootstrapEvent) {
      case "bootstrap.started":
        live.base_revision = (p["base_revision"] as string | undefined) ?? null;
        live.execution = (p["execution"] as ExecutionKind | undefined) ?? null;
        live.repair = p["repair"] === true;
        live.max_iterations = (p["max_iterations"] as number | undefined) ?? null;
        live.max_wall_minutes = (p["max_wall_minutes"] as number | undefined) ?? null;
        live.test_smoke_minutes = (p["test_smoke_minutes"] as number | undefined) ?? null;
        live.test_soft_cut_minutes = (p["test_soft_cut_minutes"] as number | undefined) ?? null;
        break;
      case "bootstrap.host_execution":
        live.execution = "host";
        break;
      case "bootstrap.discovered": {
        const d = p as unknown as Discovered & { uncovered: string[] };
        live.discovered = d;
        for (const w of d.workspaces) lanes.set(w.dir, { dir: w.dir, stack: w.stack, steps: plannedSteps(w), checks: [], iteration: 0 });
        live.phase = "probing";
        break;
      }
      case "bootstrap.step_progress": {
        // A running test step counts files as they finish; the step keeps its place, only the count moves.
        const purpose = p["purpose"] as ProbePurpose;
        const l = lane(p["workspace"] as string);
        const progress = { done: p["done"] as number, unit: p["unit"] as "files" | "packages" | "percent" };
        const list = purpose === "probe" ? l.steps : l.checks.filter((c) => c.purpose === purpose);
        const at = list.findIndex((s) => s.step === (p["step"] as StepName));
        if (at !== -1) {
          const target = list[at]!;
          const idx = purpose === "probe" ? at : l.checks.indexOf(target as (typeof l.checks)[number]);
          if (purpose === "probe") l.steps[idx] = { ...target, progress };
          else l.checks[idx] = { ...(target as (typeof l.checks)[number]), progress };
        }
        break;
      }
      case "bootstrap.step_started":
      case "bootstrap.step_finished": {
        const iteration = p["iteration"] as number;
        const purpose = p["purpose"] as ProbePurpose;
        const step = p["step"] as StepName;
        const l = lane(p["workspace"] as string);
        live.iteration = Math.max(live.iteration, iteration);
        live.phase = purpose === "probe" ? "probing" : purpose;
        const started = e.type === "bootstrap.step_started";
        const next: LiveStep = started
          ? { step, state: "running", run: p["run"] as string, started_at: e.ts }
          : {
              step,
              state: p["class"] as StepClass,
              duration_ms: p["duration_ms"] as number,
              signature: (p["signature"] as string | null | undefined) ?? null,
              ...(p["tests"] ? { tests: p["tests"] as { total: number; failed: number } } : {}),
              ...(p["progress"] ? { progress: p["progress"] as { done: number; unit: "files" | "packages" | "percent" } } : {}),
              ...(typeof p["tail"] === "string" ? { tail: p["tail"] } : {}),
            };
        if (purpose === "probe") {
          // A new round of the recipe: every step of the lane starts again from pending.
          if (iteration !== l.iteration) {
            l.steps = l.steps.map((s) => ({ step: s.step, state: "pending", ...(s.run ? { run: s.run } : {}) }));
            l.iteration = iteration;
          }
          const at = l.steps.findIndex((s) => s.step === step);
          const merged: LiveStep = at === -1 ? next : { ...l.steps[at]!, ...next, ...(started ? {} : { run: l.steps[at]!.run }) };
          if (at === -1) l.steps.push(merged);
          else l.steps[at] = merged;
        } else {
          const at = l.checks.findIndex((s) => s.step === step && s.purpose === purpose);
          const merged = { ...(at === -1 ? {} : l.checks[at]!), ...next, purpose };
          if (at === -1) l.checks.push(merged);
          else l.checks[at] = merged;
        }
        break;
      }
      case "bootstrap.probe_result": {
        const iteration = p["iteration"] as number;
        const outcome = p["outcome"] as BootstrapOutcome;
        probes.push({ iteration, outcome, reasons: (p["reasons"] as string[] | undefined) ?? [] });
        const r = repairs.filter((x) => x.iteration === iteration && x.status === "applied").at(-1);
        if (r) r.result = outcome;
        break;
      }
      case "bootstrap.repair_proposed":
        live.phase = "repairing";
        repairs.push({ iteration: p["iteration"] as number, stage: "repair", source: (p["source"] as LiveRepair["source"] | undefined) ?? null, ops: (p["ops"] as string[] | undefined) ?? [], addressing: (p["addressing"] as LiveRepair["addressing"] | undefined) ?? [], status: "proposed" });
        break;
      case "bootstrap.repair_applied": {
        const stage = (p["stage"] as LiveRepair["stage"] | undefined) ?? "repair";
        const iteration = p["iteration"] as number;
        const r = repairs.find((x) => x.iteration === iteration && x.stage === stage && x.status === "proposed");
        if (r) r.status = "applied";
        else repairs.push({ iteration, stage, source: (p["source"] as LiveRepair["source"] | undefined) ?? null, ops: (p["ops"] as string[] | undefined) ?? [], addressing: [], status: "applied" });
        break;
      }
      case "bootstrap.repair_refused": {
        const stage = (p["stage"] as LiveRepair["stage"] | undefined) ?? "repair";
        const iteration = (p["iteration"] as number | undefined) ?? live.iteration;
        const problems = (p["problems"] as string[] | undefined) ?? [];
        const r = repairs.find((x) => x.iteration === iteration && x.stage === stage && x.status === "proposed");
        if (r) {
          r.status = "refused";
          r.problems = problems;
        } else repairs.push({ iteration, stage, source: "agent", ops: [], addressing: [], status: "refused", problems });
        break;
      }
      case "bootstrap.converged":
        live.converged = { outcome: p["outcome"] as BootstrapOutcome, recipe_digest: p["recipe_digest"] as string };
        live.phase = "recording";
        break;
      case "bootstrap.unconverged":
        live.unconverged = {
          outcome: p["outcome"] as BootstrapOutcome,
          ...(typeof p["failure_mode"] === "string" ? { failure_mode: p["failure_mode"] } : {}),
          ...(typeof p["detail"] === "string" ? { detail: p["detail"] } : {}),
          reasons: (p["reasons"] as string[] | undefined) ?? [],
          blockers: (p["blockers"] as { name: string; why: string }[] | undefined) ?? [],
        };
        live.phase = "recording";
        break;
      case "bootstrap.finding_raised":
        break;
      case "bootstrap.finished":
        live.finished = p as unknown as LiveFinished;
        live.phase = "done";
        break;
      default:
        live.extension = { ...(live.extension ?? {}), [e.type]: p };
        break;
    }
  }
  live.lanes = [...lanes.values()].map((l) => ({ dir: l.dir, stack: l.stack, steps: l.steps, checks: l.checks }));
  live.probes = probes;
  live.repairs = repairs;
  return live;
}

const RUN_FILE = "run.json";
const runFilePath = (root: string): string => join(runtimeDir(root), "bootstrap", RUN_FILE);

/** How often a running bootstrap renews its mark, so a reader in another container (the platform's floor) sees it alive. */
export const RUN_HEARTBEAT_MS = 15_000;
// Four missed renewals: a busy host is late, a dead one is not coming back.
const RUN_STALE_MS = 4 * RUN_HEARTBEAT_MS;

/** Which process, on which host, is running which bootstrap, and when it last said so; the rest of a run's state is its log. */
interface RunMark {
  readonly trace_id: string;
  readonly pid: number;
  readonly host: string;
  readonly started_at: string;
  readonly heartbeat_at: string;
}

/** Marks `trace` as running in this process and renews it; a reader tells a run in progress from one whose process died. */
export function markBootstrapRunning(root: string, trace: string, now: Date, startedMs: number = now.getTime()): void {
  mkdirSync(join(runtimeDir(root), "bootstrap"), { recursive: true });
  atomicWriteFileSync(runFilePath(root), `${JSON.stringify({ trace_id: trace, pid: process.pid, host: hostname(), started_at: new Date(startedMs).toISOString(), heartbeat_at: now.toISOString() } satisfies RunMark)}\n`);
}

function readMark(root: string): RunMark | null {
  try {
    return existsSync(runFilePath(root)) ? (JSON.parse(readFileSync(runFilePath(root), "utf8")) as RunMark) : null;
  } catch {
    // A mark cut short by a crash says nothing; the log still does.
    return null;
  }
}

export interface BootstrapRunState {
  /** `queued`: asked for, waiting for a worker (the platform). */
  readonly state: "idle" | "queued" | "running" | "finished" | "failed";
  readonly trace_id?: string;
  readonly started_at?: string;
  readonly finished_at?: string;
  readonly outcome?: BootstrapOutcome;
  readonly detail?: string;
}

/** How a reader tells a mark's run is alive: its process on this host, or a recent heartbeat from another. */
export interface Liveness {
  readonly alive: (pid: number) => boolean;
  readonly host?: string;
  readonly now?: () => number;
}

function markAlive(mark: RunMark, l: Liveness): boolean {
  if ((mark.host ?? hostname()) === (l.host ?? hostname())) return l.alive(mark.pid);
  const beat = Date.parse(mark.heartbeat_at ?? mark.started_at);
  return Number.isFinite(beat) && (l.now ?? Date.now)() - beat < RUN_STALE_MS;
}

/** Where the newest bootstrap stands, from its log, and from its process while the log has no end. */
export function bootstrapRunState(root: string, live: BootstrapLive | null, liveness: Liveness | ((pid: number) => boolean)): BootstrapRunState {
  const l: Liveness = typeof liveness === "function" ? { alive: liveness } : liveness;
  const mark = readMark(root);
  if (live?.finished) {
    const f = live.finished;
    const detail = f.detail ?? f.not_written;
    return { state: f.state, trace_id: live.trace_id, started_at: live.started_at, finished_at: live.last_at, ...(f.outcome ? { outcome: f.outcome } : {}), ...(detail ? { detail } : {}) };
  }
  if (mark && markAlive(mark, l) && (!live || mark.trace_id >= live.trace_id)) return { state: "running", trace_id: mark.trace_id, started_at: mark.started_at };
  if (live) return { state: "failed", trace_id: live.trace_id, started_at: live.started_at, detail: "the process running it ended before it finished" };
  return { state: "idle" };
}
