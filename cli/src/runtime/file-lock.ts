// Cross-process exclusive lock on a lock file (design.md §19.5 atomic
// writes). Used where more than one process may write the same file — a
// run's hash-chained events.jsonl can be appended by the orchestrator and
// by concurrent intake deliveries (FR-INTAKE-01). Exclusive create
// (`wx`) is atomic on every local filesystem; a lock whose holder died is
// broken after STALE_LOCK_MS so a crash never wedges the log.

import { closeSync, openSync, rmSync, statSync, writeSync } from "node:fs";

// Appends take milliseconds; 10s of waiting means something is wrong, not busy.
export const LOCK_TIMEOUT_MS = 10_000;
// No holder keeps an append lock this long; an older lock file is a crashed holder's.
export const STALE_LOCK_MS = 30_000;
// Short enough to keep contention latency low, long enough not to spin a core.
const RETRY_INTERVAL_MS = 5;

export class LockTimeoutError extends Error {
  readonly failureMode = "lock_timeout";
  constructor(readonly lockPath: string) {
    super(`timed out after ${LOCK_TIMEOUT_MS}ms waiting for ${lockPath}`);
    this.name = "LockTimeoutError";
  }
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms);
}

function tryAcquire(lockPath: string): boolean {
  try {
    const fd = openSync(lockPath, "wx");
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

function breakIfStale(lockPath: string, now: number): void {
  try {
    if (now - statSync(lockPath).mtimeMs > STALE_LOCK_MS) rmSync(lockPath, { force: true });
  } catch (err) {
    // The holder released it between our failed acquire and the stat — just retry.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** Runs `fn` while holding `lockPath`; always releases it. Throws LockTimeoutError if it cannot be acquired in time. */
export function withFileLock<T>(lockPath: string, fn: () => T, timeoutMs: number = LOCK_TIMEOUT_MS): T {
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquire(lockPath)) {
    const now = Date.now();
    if (now >= deadline) throw new LockTimeoutError(lockPath);
    breakIfStale(lockPath, now);
    sleepSync(RETRY_INTERVAL_MS);
  }
  try {
    return fn();
  } finally {
    rmSync(lockPath, { force: true });
  }
}
