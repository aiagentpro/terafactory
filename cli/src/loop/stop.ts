// Stop for one unit or the whole line (W3-CORE-006, FR-RUN-02,
// NFR-CONTROL-01). Design: docs/design.md §11.6. SIGTERM reaches every
// process group of the target's attempts; SIGKILL follows a grace
// period if any process is still alive; the halt log records who
// stopped it and why.

import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";

/** True if the process (or process group leader) is still alive. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Sends `signal` to the whole process group led by `pid` (POSIX: negative pid targets the group). */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: already gone. Nothing to do.
  }
}

export interface ProcessGroup {
  readonly unitId: string;
  /** The process group leader pid — the attempt MUST have been spawned with `detached: true` so this pid is also its own group id. */
  readonly pid: number;
}

export class ProcessRegistry {
  private readonly groups = new Map<string, Set<number>>();

  register(unitId: string, pid: number): void {
    let set = this.groups.get(unitId);
    if (!set) {
      set = new Set();
      this.groups.set(unitId, set);
    }
    set.add(pid);
  }

  unregister(unitId: string, pid: number): void {
    const set = this.groups.get(unitId);
    if (!set) return;
    set.delete(pid);
    if (set.size === 0) this.groups.delete(unitId);
  }

  pidsFor(unitId: string): readonly number[] {
    return [...(this.groups.get(unitId) ?? [])];
  }

  allUnitIds(): readonly string[] {
    return [...this.groups.keys()];
  }
}

export interface StopOptions {
  readonly actor: { readonly kind: string; readonly id: string };
  readonly reason: string;
  readonly traceId: string;
  readonly gracePeriodMs?: number;
  readonly pollIntervalMs?: number;
}

const DEFAULT_GRACE_PERIOD_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 100;
// SIGKILL is uncatchable and the OS always honors it, but the target
// only actually disappears from `kill(pid, 0)`'s view once it's been
// reaped — there is a real (if usually brief) window between "signal
// sent" and "confirmed gone". NFR-CONTROL-01 requires verifying no
// descendant remains, so stop() polls for that confirmation rather than
// returning the instant the signal is dispatched.
const SIGKILL_CONFIRM_TIMEOUT_MS = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Stops every process group registered for `unitId`: SIGTERM to each
 * group immediately, then polls until every process is gone or the
 * grace period elapses, escalating to SIGKILL for anything still alive.
 * Always writes a halt-log entry (`operator_stop`) recording who
 * stopped it and why, whether or not any process was actually running.
 */
export async function stopUnit(registry: ProcessRegistry, consumerRoot: string, unitId: string, options: StopOptions): Promise<void> {
  const grace = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
  const pollInterval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pids = registry.pidsFor(unitId);

  for (const pid of pids) signalGroup(pid, "SIGTERM");

  const deadline = Date.now() + grace;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) break;
    await sleep(pollInterval);
  }
  for (const pid of pids) {
    if (isAlive(pid)) signalGroup(pid, "SIGKILL");
  }
  const killDeadline = Date.now() + SIGKILL_CONFIRM_TIMEOUT_MS;
  while (Date.now() < killDeadline && pids.some(isAlive)) {
    await sleep(pollInterval);
  }
  for (const pid of pids) registry.unregister(unitId, pid);

  writeHaltLogEntry(consumerRoot, {
    failureMode: "operator_stop",
    traceId: options.traceId,
    context: { unit_id: unitId, actor_kind: options.actor.kind, actor_id: options.actor.id, reason: options.reason },
  });
}

/** Stops every unit currently registered — `terafactory stop --line`. */
export async function stopLine(registry: ProcessRegistry, consumerRoot: string, options: StopOptions): Promise<void> {
  for (const unitId of registry.allUnitIds()) {
    await stopUnit(registry, consumerRoot, unitId, options);
  }
}
