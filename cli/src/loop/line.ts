// Continuous mode (FR-LOOP-01, Symphony SPEC.md §8.1/§8.4):
// `terafactory run` runs a pass of the loop every `polling.interval_ms`
// (WORKFLOW.md), backs off after a failing pass, pauses while a person has
// stopped the line, and records what it is doing in
// `.terafactory/runtime/line.json` so the floor can say whether the line is
// running and when the next pass is. One line per project: a second loop
// refuses to start while the first is alive. Intake is idempotent, so a
// restart never claims a ticket twice.

import { mkdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { assertSameBuild, readFloorStatus, readLiveStatus, thisBuild } from "../runtime/process-status.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { redactText } from "../harness/redaction.ts";
import type { RunOnceSummary } from "./orchestrator.ts";
import { LineAdmission } from "./admission.ts";

/** Symphony SPEC.md §5.3 default poll interval. */
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
/** §8.4: exponential backoff after a failing pass, capped so a flaky tracker is retried within minutes. */
export const MAX_BACKOFF_MS = 5 * 60_000;
const LINE_FILE = "line.json";

// needs_agent: the platform's fleet takes no ticket while the project has no agent chosen.
export type LineState = "running" | "waiting" | "backing_off" | "paused" | "needs_agent";

export interface LineStatus {
  readonly schema_version: 1;
  readonly pid: number;
  readonly host: string;
  /** The build the loop runs; absent in files written before it. */
  readonly version?: string;
  readonly root?: string;
  readonly started_at: string;
  readonly interval_ms: number;
  readonly state: LineState;
  readonly next_pass_at: string | null;
  /** `failure_mode` types a failed pass's error, so the floor can offer its fix. */
  readonly last_pass: { readonly started_at: string; readonly finished_at: string; readonly dispatched: number; readonly halted: number; readonly error?: string; readonly failure_mode?: string } | null;
}

export class LineBusyError extends Error {
  readonly failure_mode = "line.already_running";
  constructor(readonly pid: number, host: string) {
    super(`the line is already running (pid ${pid} on ${host})`);
    this.name = "LineBusyError";
  }
}

export function linePath(consumerRoot: string): string {
  return join(runtimeDir(consumerRoot), LINE_FILE);
}

/** The running line's status, or null when no loop is running (no file, or its process has gone). */
export function readLine(consumerRoot: string): LineStatus | null {
  return readLiveStatus<LineStatus>(linePath(consumerRoot));
}

function write(consumerRoot: string, status: LineStatus): void {
  // The first pass on a fresh project has not created the runtime directory yet.
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  atomicWriteFileSync(linePath(consumerRoot), `${JSON.stringify(status, null, 2)}\n`);
}

/** Whether a person stopped the whole line and has not started it again, as the event log records. */
export function lineStopped(consumerRoot: string): boolean {
  return projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).line?.stopped === true;
}

/** What a pass shares with the line: the units in flight, and a call once it has taken its tickets. */
export interface PassAdmission {
  readonly admission: LineAdmission;
  readonly onAdmitted: () => void;
}

export interface ContinuousOptions {
  readonly consumerRoot: string;
  readonly intervalMs: number;
  /** One pass; the orchestrator's runOnce in production. */
  readonly pass: (admission: PassAdmission) => Promise<RunOnceSummary>;
  readonly signal: AbortSignal;
  readonly onPass?: (summary: RunOnceSummary | null, error: string | null) => void;
  readonly now?: () => Date;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Waits `ms` or until `signal` aborts; either way its abort listener is gone, so a line running for hours keeps none per pass. */
export function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Backoff after `failures` consecutive failing passes: interval × 2^failures, capped. */
export function backoffMs(intervalMs: number, failures: number): number {
  return Math.min(intervalMs * 2 ** failures, MAX_BACKOFF_MS);
}

/**
 * Runs passes until `signal` aborts. A pass's units may still be running
 * when the next poll comes: the line polls on its interval regardless, and
 * the new pass takes only tickets no earlier pass holds, so a slot is
 * refilled as soon as a unit ends. The next poll waits only for
 * the current pass to take its tickets. Throws LineBusyError when another
 * loop is alive for the project. On abort, waits for every pass's units,
 * then removes line.json.
 */
export async function runContinuously(opts: ContinuousOptions): Promise<void> {
  const busy = readLine(opts.consumerRoot);
  if (busy && busy.pid !== process.pid) throw new LineBusyError(busy.pid, busy.host);
  assertSameBuild("floor", readFloorStatus(opts.consumerRoot));
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? defaultSleep;
  const base = { schema_version: 1 as const, pid: process.pid, host: hostname(), ...thisBuild(), started_at: now().toISOString(), interval_ms: opts.intervalMs };
  const admission = new LineAdmission();
  const passes = new Set<Promise<void>>();
  let last: LineStatus["last_pass"] = null;
  let failures = 0;
  const status = (state: LineState, waitMs: number | null) => write(opts.consumerRoot, { ...base, state, next_pass_at: waitMs === null ? null : new Date(now().getTime() + waitMs).toISOString(), last_pass: last });
  try {
    while (!opts.signal.aborted) {
      if (lineStopped(opts.consumerRoot)) {
        // A person stopped the line: take no new work until they resume it.
        status("paused", opts.intervalMs);
        await sleep(opts.intervalMs, opts.signal);
        continue;
      }
      status("running", null);
      const started = now().toISOString();
      let admitted!: () => void;
      const taken = new Promise<void>((resolve) => (admitted = resolve));
      const pass: Promise<void> = opts.pass({ admission, onAdmitted: admitted }).then((summary) => {
        failures = 0;
        last = { started_at: started, finished_at: now().toISOString(), dispatched: summary.dispatched.filter((d) => d.kind !== "skipped").length, halted: summary.dispatched.filter((d) => d.kind === "halted").length };
        opts.onPass?.(summary, null);
      }, (err: unknown) => {
        const error = redactText(err instanceof Error ? err.message : String(err));
        const typed = (err as { failure_mode?: unknown; failureMode?: unknown } | null)?.failure_mode ?? (err as { failureMode?: unknown } | null)?.failureMode;
        last = { started_at: started, finished_at: now().toISOString(), dispatched: 0, halted: 0, error, ...(typeof typed === "string" ? { failure_mode: typed } : {}) };
        opts.onPass?.(null, error);
        failures++;
      }).finally(() => passes.delete(pass));
      passes.add(pass);
      // The next poll waits for this pass to take its tickets, not for them to finish.
      await Promise.race([pass, taken]);
      const wait = failures === 0 ? opts.intervalMs : backoffMs(opts.intervalMs, failures);
      status(failures === 0 ? "waiting" : "backing_off", wait);
      await sleep(wait, opts.signal);
    }
  } finally {
    // Units already running finish, as they did when one pass ran at a time.
    await Promise.allSettled([...passes]);
    const current = readLine(opts.consumerRoot);
    if (current?.pid === process.pid) rmSync(linePath(opts.consumerRoot), { force: true });
  }
}

// A freshly started loop writes line.json within its first moments; 5 s covers a cold Node start.
export const LINE_UP_WAIT_MS = 5_000;
const LINE_UP_POLL_MS = 100;

/** Waits until a loop has written its status for `consumerRoot`, so the floor reports the line as running right after Start. */
export async function waitForLine(consumerRoot: string, timeoutMs: number = LINE_UP_WAIT_MS): Promise<LineStatus | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = readLine(consumerRoot);
    if (status || Date.now() >= deadline) return status;
    await new Promise((r) => setTimeout(r, LINE_UP_POLL_MS));
  }
}
