// Units building at once across every project on a Team Server (
// AC4): each project's line keeps its own slots, and on a server
// with server.yaml max_concurrent a unit also holds one of the server's,
// a file under the data volume's slots/ held by its line's process. A slot
// whose process has gone is reclaimed, so a crashed line holds nothing.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { processAlive } from "../runtime/process-status.ts";

// How often a unit waiting for a server slot looks again; units take minutes, so seconds are plenty.
const POLL_MS = 2_000;
// A lock older than this was left by a process that died holding it.
const STALE_LOCK_MS = 30_000;

export const serverSlotsDir = (dataDir: string): string => join(dataDir, "slots");

interface Holder {
  readonly pid: number;
  readonly host: string;
  readonly unit: string;
  readonly project: string;
}

/** Runs `fn` holding the slots directory's lock (an atomic mkdir), so two lines never count at once. */
function locked<T>(dir: string, fn: () => T): T | undefined {
  const lock = join(dir, ".lock");
  try {
    mkdirSync(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    try {
      const age = Date.now() - Number(readFileSync(join(lock, "at"), "utf8"));
      if (age > STALE_LOCK_MS) rmSync(lock, { recursive: true, force: true });
    } catch {
      // A lock being made right now has no timestamp yet: someone else is counting.
    }
    return undefined;
  }
  try {
    writeFileSync(join(lock, "at"), String(Date.now()));
    return fn();
  } finally {
    rmSync(join(lock, "at"), { force: true });
    rmdirSync(lock);
  }
}

/** The slots held now by live processes; files of processes that have gone are removed. */
export function heldServerSlots(dir: string): Holder[] {
  if (!existsSync(dir)) return [];
  const held: Holder[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    try {
      const h = JSON.parse(readFileSync(join(dir, f), "utf8")) as Holder;
      if (h.host === hostname() && !processAlive(h.pid)) rmSync(join(dir, f), { force: true });
      else held.push(h);
    } catch {
      // A torn file holds no slot.
      rmSync(join(dir, f), { force: true });
    }
  }
  return held;
}

/** Takes one of the server's `max` slots for `unit`, waiting while all are held; resolves to its release. */
export async function acquireServerSlot(dataDir: string, max: number, project: string, unit: string, onWait: (held: number) => void = () => undefined, pollMs: number = POLL_MS): Promise<() => void> {
  const dir = serverSlotsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${project}--${unit}--${process.pid}.json`.replace(/[^A-Za-z0-9._-]/g, "_"));
  let told = false;
  for (;;) {
    const took = locked(dir, () => {
      const held = heldServerSlots(dir);
      if (held.length >= max) return held.length;
      writeFileSync(file, JSON.stringify({ pid: process.pid, host: hostname(), unit, project }));
      return -1;
    });
    if (took === -1) return () => rmSync(file, { force: true });
    if (took !== undefined && !told) {
      onWait(took);
      told = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
