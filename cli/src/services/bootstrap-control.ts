// The floor's view of a project's bootstrap (BOOT.3, BOOT.4, BOOT.6..BOOT.8,
// BOOT.11): where it stands, what it proved, what it could not fix, the
// actions on each finding, and the newest bootstrap as it happens. A run takes
// minutes, so it is started in the background; what the page shows of it is
// a projection of the bootstrap's own event log (ADR-051), so it survives a
// restart of the floor and shows a run started from the terminal the same
// way. Nothing here is a second implementation: every action is the same
// function the terminal command calls.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { terafactoryRoot } from "../adapters/loader.ts";
import { applyFinding, ApplyError } from "../bootstrap/apply.ts";
import { baselineHolds, readBaseline, type BootstrapBaseline } from "../bootstrap/baseline.ts";
import { readFindings, writeFindings, type Finding } from "../bootstrap/findings.ts";
import { recipeInConfig } from "../bootstrap/persist.ts";
import { commentEvidence, dismiss, raiseStory, type TrackerTarget } from "../bootstrap/recommend.ts";
import { bootstrapProject } from "../bootstrap/run.ts";
import { revisionOf } from "../bootstrap/loop.ts";
import { bootstrapRunState, bootstrapSignature, latestBootstrapTrace, projectBootstrap, readBootstrapLog, type BootstrapLive, type BootstrapRunState } from "../bootstrap/stream.ts";
import { readiness, type Readiness } from "../bootstrap/words.ts";
import { loadConfig, type BootstrapConfig } from "../config/config-loader.ts";
import { extensions } from "../extension/registry.ts";
import type { UploadRecord, ImportOptions, ImportResult } from "../extension/setup.ts";
import { configPathFor, settingsManaged, writeSettingsVersion } from "../config/managed-settings.ts";
import { mapRepository } from "./repo-survey.ts";
import { processAlive } from "../runtime/process-status.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import type { ConfigChangeActor } from "./config-commit.ts";
import { readOnlyAgent } from "./control-context.ts";

export type { BootstrapRunState } from "../bootstrap/stream.ts";

/** Where a bootstrap started here would run its project's commands, and whether one can start at all (BOOT.11). */
export interface BootstrapWhere {
  /** A container sandbox, this machine, or nowhere: a sandbox is required and none is configured. */
  readonly execution: "container" | "host" | null;
  /** On the platform: a worker runs it, in the organization's sandbox, and its repairs use the organization's model key (BOOT.12). */
  readonly worker?: true;
  readonly can_start: boolean;
  readonly why_not?: string;
}

export interface BootstrapView {
  readonly recipe: {
    readonly present: boolean;
    readonly digest: string | null;
    readonly derived_by: string | null;
    readonly system_packages: readonly string[];
    readonly workspaces: readonly { readonly dir: string; readonly stack: string; readonly tests: boolean; readonly holdout: boolean }[];
  };
  readonly baseline: BootstrapBaseline | null;
  /** Whether the baseline describes the default branch as it is now under the recipe in force. */
  readonly baseline_current: boolean | null;
  readonly findings: readonly Finding[];
  readonly policy: BootstrapConfig["recommendations"] & { readonly repair: boolean };
  readonly tracker: "kanban" | "none" | string;
  readonly run: BootstrapRunState;
  /** The newest bootstrap, folded from its log; null before the first. */
  readonly live: BootstrapLive | null;
  readonly where: BootstrapWhere;
  /** The default branch, by name. */
  readonly base: string;
  readonly readiness: Readiness;
  /** Artefacts uploaded for the project. */
  readonly uploads: readonly UploadRecord[];
}

export interface FloorBootstrap {
  describe(): Promise<BootstrapView>;
  /** Changes whenever anything describe() reads changes: what the live stream watches. */
  signature(): string;
  start(write: boolean, who: ConfigChangeActor): Promise<{ readonly started: boolean; readonly detail?: string }>;
  raise(id: string, who: ConfigChangeActor): Promise<{ readonly ok: boolean; readonly ticket?: string; readonly detail?: string; /** The story was created but not put in the backlog, and where it is. */ readonly note?: string }>;
  apply(id: string, who: ConfigChangeActor): Promise<{ readonly ok: boolean; readonly committed?: boolean; readonly detail?: string }>;
  dismiss(id: string, reason: string, who: ConfigChangeActor): Promise<{ readonly ok: boolean; readonly detail?: string }>;
  /** Keeps an artefact a finding asked for, then proves the environment again so an extension reads it. */
  upload(kind: string, name: string, content: Buffer, who: ConfigChangeActor): Promise<{ readonly ok: boolean; readonly detail?: string; readonly started?: boolean }>;
  /** Imports source into the repository the platform keeps as one commit, then proves the environment again so what an extension reads is rebuilt on it. */
  importSource(name: string, content: Buffer, o: Omit<ImportOptions, "by" | "now">, who: ConfigChangeActor): Promise<ImportResult & { readonly started?: boolean }>;
}

/** A platform or server sandbox is configured: the project's code never runs on this host there. */
const sandboxRequired = (env: NodeJS.ProcessEnv): boolean => env["TERA_PLATFORM_SANDBOX"] !== undefined || env["TERA_SERVER_SANDBOX"] !== undefined;

/**
 * Where a bootstrap would run, said before it is started; the same rule
 * openSandbox applies when it runs. On the platform it is a worker's job, and
 * a platform process with no queue to give it to runs nothing itself.
 */
export function whereItRuns(checksContainer: unknown, env: NodeJS.ProcessEnv, onWorker = false): BootstrapWhere {
  if (onWorker) return { execution: "container", can_start: true, worker: true };
  if (env["TERA_PLATFORM_DATA"] !== undefined || env["TERA_PLATFORM_SANDBOX"] !== undefined) return { execution: null, can_start: false, why_not: "On the hosted platform a bootstrap runs only on a worker, in your organization's sandbox; this floor has no worker to give it to." };
  if (checksContainer) return { execution: "container", can_start: true };
  if (sandboxRequired(env)) return { execution: null, can_start: false, why_not: "This server never runs a project's code on its own host, and the project has no container sandbox (runner.checks_container) to run it in. Configure one, then prove the environment." };
  return { execution: "host", can_start: true };
}

/** The size and time of each file the view reads, so a change to any of them is seen. */
const fileSig = (path: string): string => (existsSync(path) ? `${statSync(path).size}:${statSync(path).mtimeMs}` : "-");

/** The platform's queue of bootstrap jobs for one project (BOOT.12): a worker runs it, never the floor's process. */
export interface BootstrapQueue {
  /** Queues one; false when one is already queued or running. */
  enqueue(write: boolean, who: ConfigChangeActor): Promise<boolean>;
  /** Where the project's bootstrap job stands. */
  state(): Promise<"queued" | "running" | null>;
}

export interface FloorBootstrapDeps {
  readonly trackerTarget: (root: string) => Promise<TrackerTarget>;
  /** On the platform: where a bootstrap is sent instead of run here. */
  readonly queue?: BootstrapQueue;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

export function floorBootstrap(root: string, deps: FloorBootstrapDeps): FloorBootstrap {
  const env = deps.env ?? process.env;
  const now = deps.now ?? ((): Date => new Date());
  const save = (f: readonly Finding[]): void => writeFindings(root, { schema_version: 1, findings: [...f] });
  const find = (id: string): Finding | undefined => readFindings(root).findings.find((f) => f.id === id);

  return {
    async describe() {
      const config = await loadConfig(root, terafactoryRoot());
      const text = existsSync(configPathFor(root)) ? readFileSync(configPathFor(root), "utf8") : "";
      const recipe = recipeInConfig(text);
      const baseline = readBaseline(root);
      const tracker = await deps.trackerTarget(root);
      const trace = latestBootstrapTrace(root);
      const live = trace ? projectBootstrap(readBootstrapLog(root, trace)) : null;
      let run = bootstrapRunState(root, live, { alive: processAlive });
      // On the platform the job says what the log cannot yet: asked for and waiting, or just taken by a worker.
      if (deps.queue && run.state !== "running") {
        const job = await deps.queue.state();
        if (job === "queued") run = { state: "queued" };
        else if (job === "running" && (live === null || live.finished !== null || run.state === "failed")) run = { state: "running" };
      }
      const recipeState = { present: recipe !== null, digest: recipe?.provenance?.recipe_digest ?? null };
      const baselineCurrent = baseline && recipe?.provenance?.recipe_digest ? baselineHolds(baseline, revisionOf(root, config.project.default_base), recipe.provenance.recipe_digest) : null;
      return {
        recipe: {
          present: recipe !== null,
          digest: recipe?.provenance?.recipe_digest ?? null,
          derived_by: recipe?.provenance?.derived_by ?? null,
          system_packages: recipe?.system_packages ?? [],
          workspaces: (recipe?.workspaces ?? []).map((w) => ({ dir: w.dir, stack: w.stack, tests: w.test !== undefined, holdout: w.holdout !== undefined })),
        },
        baseline,
        baseline_current: baselineCurrent,
        findings: readFindings(root).findings,
        policy: { ...config.bootstrap.recommendations, repair: config.bootstrap.repair },
        tracker: tracker.kind === "adapter" ? tracker.impl : tracker.kind,
        run,
        live,
        where: whereItRuns(config.runner.checks_container, env, deps.queue !== undefined),
        base: config.project.default_base,
        readiness: readiness({ run, live, recipe: recipeState, baseline, baseline_current: baselineCurrent, base: config.project.default_base }),
        uploads: extensions.setup()?.listUploads?.(root) ?? [],
      };
    },
    signature() {
      return [bootstrapSignature(root), fileSig(join(runtimeDir(root), "bootstrap", "run.json")), fileSig(join(runtimeDir(root), "bootstrap", "findings.json")), fileSig(configPathFor(root)), fileSig(extensions.setup()?.uploadLogPath?.(root) ?? ""), fileSig(extensions.setup()?.importLogPath?.(root) ?? "")].join("|");
    },
    async start(write, who) {
      const config = await loadConfig(root, terafactoryRoot());
      const where = whereItRuns(config.runner.checks_container, env, deps.queue !== undefined);
      if (!where.can_start) return { started: false, detail: where.why_not ?? "a bootstrap cannot run here" };
      const trace = latestBootstrapTrace(root);
      if (bootstrapRunState(root, trace ? projectBootstrap(readBootstrapLog(root, trace)) : null, { alive: processAlive }).state === "running") return { started: false, detail: "a bootstrap is already running" };
      // On the platform a worker runs it, in the organization's sandbox; nothing of the project runs in this process.
      if (deps.queue) return (await deps.queue.enqueue(write, who)) ? { started: true } : { started: false, detail: "a bootstrap is already waiting for a worker or running" };
      // Detached from the request: it takes minutes; it marks itself running and records every event in its own log.
      bootstrapProject({
        root, repair: true, deriveHoldouts: true, fromConfig: false, write, requireSandbox: sandboxRequired(env), who, trace: newTraceId(),
        agent: readOnlyAgent, tracker: deps.trackerTarget, now,
      }).catch((err: unknown) => {
        // Its log already ends with a failed finished event naming why; this is for whoever reads the server's own log.
        process.stderr.write(`${JSON.stringify({ event: "bootstrap.failed", failure_mode: (err as { failure_mode?: string }).failure_mode ?? "bootstrap.workspace_failed", detail: err instanceof Error ? err.message.slice(0, 200) : "failed" })}\n`);
      });
      return { started: true };
    },
    async raise(id, _who) {
      const f = find(id);
      if (!f) return { ok: false, detail: `no finding ${id}` };
      // Already a story: the proof's current evidence is added to it as a comment, never a second story.
      if (f.ticket) {
        const target = await deps.trackerTarget(root);
        // A card on the floor's own kanban is already there; only a tracker the adapters reach takes a comment.
        if (target.kind !== "adapter") return { ok: false, detail: `${id} is already ${f.ticket}` };
        const added = await commentEvidence(root, f, target);
        return added.ok ? { ok: true, ticket: f.ticket, ...(added.note ? { note: added.note } : {}) } : { ok: false, detail: added.reason };
      }
      const r = await raiseStory(root, f, await deps.trackerTarget(root));
      if (!r.ok) return { ok: false, detail: r.reason };
      save(readFindings(root).findings.map((x) => (x.id === id ? { ...x, status: "raised" as const, ticket: r.ticket } : x)));
      return { ok: true, ticket: r.ticket, ...(r.note ? { note: r.note } : {}) };
    },
    async apply(id, who) {
      const f = find(id);
      if (!f) return { ok: false, detail: `no finding ${id}` };
      try {
        const r = await applyFinding(root, terafactoryRoot(), f, who);
        save(readFindings(root).findings.map((x) => (x.id === id ? { ...x, status: "applied" as const, ...(r.pull_request ? { pull_request: r.pull_request } : {}) } : x)));
        return { ok: true, committed: r.committed, ...(r.kept ? { kept: true } : {}), ...(r.pull_request ? { pull_request: r.pull_request } : {}) };
      } catch (err) {
        if (err instanceof ApplyError) return { ok: false, detail: err.message };
        throw err;
      }
    },
    async upload(kind, name, content, who) {
      const kept = extensions.setup()?.storeUpload?.(root, kind, name, content, who.id, now()) ?? { ok: false as const, reason: "unavailable", detail: "uploads of this kind are not part of this edition" };
      if (!kept.ok) return { ok: false, detail: kept.detail };
      // Kept either way; a proof already running reads it next time.
      const r = await this.start(false, who);
      return { ok: true, started: r.started, ...(r.detail ? { detail: r.detail } : {}) };
    },
    async importSource(name, content, o, who) {
      const r = extensions.setup()?.importSource?.(root, name, content, { ...o, by: who.id, now: now() }) ?? { ok: false as const, failure_mode: "import.unavailable" as const, detail: "importing legacy source is not part of this edition" };
      if (!r.ok) return r;
      // A project set up while its repository was empty learns what it is from what was uploaded.
      if (settingsManaged(root) && mapRepository(root).extension) {
        const text = readFileSync(configPathFor(root), "utf8");
        const on = extensions.setup()?.withOn?.(text) ?? text;
        if (on !== text) writeSettingsVersion(root, on, who.id, "source was uploaded: what an extension reads in it is switched on");
      }
      // The new revision is the base now: setup rebuilds its graph, and rules whose cited lines changed show stale.
      const started = await this.start(false, who);
      return { ...r, started: started.started };
    },
    async dismiss(id, reason, who) {
      const f = find(id);
      if (!f) return { ok: false, detail: `no finding ${id}` };
      if (reason.trim() === "") return { ok: false, detail: "say why it is dismissed" };
      save(readFindings(root).findings.map((x) => (x.id === id ? dismiss(x, who.id, reason, now()) : x)));
      return { ok: true };
    },
  };
}
