// Status files of the project's long-running processes (the line's
// line.json, the floor's floor.json) and the build each runs. The
// line and the floor write the same event logs, so both must be the same
// terafactory: a floor from a checkout beside a loop from a global install
// reads and writes the runtime with different code, even at one version.

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { terafactoryRoot } from "../adapters/loader.ts";
import { atomicWriteFileSync } from "./atomic-write.ts";
import { runtimeDir } from "./runtime-state.ts";
import { terafactoryVersion } from "./version.ts";

/** Which terafactory a process runs: its package version and where it is installed. */
export interface Build {
  readonly version: string;
  readonly root: string;
}

/** What every status file carries; `version` and `root` are absent in files written before . */
export interface ProcessStatus {
  readonly pid: number;
  readonly host: string;
  readonly version?: string;
  readonly root?: string;
}

export function thisBuild(): Build {
  return { version: terafactoryVersion(), root: terafactoryRoot() };
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else — still alive.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The status in `path`, or null when there is none, it is torn, or its process on this host has gone. */
export function readLiveStatus<T extends ProcessStatus>(path: string): T | null {
  if (!existsSync(path)) return null;
  let status: T;
  try {
    status = JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (err) {
    // A torn write is replaced on the next write; until then there is no status to vouch for.
    if (err instanceof SyntaxError) return null;
    throw err;
  }
  // A status from another host cannot be checked here; it is trusted until it goes stale.
  if (status.host === hostname() && !processAlive(status.pid)) return null;
  return status;
}

export class BuildMismatchError extends Error {
  readonly failure_mode = "runtime.build_mismatch";
  constructor(readonly other: "line" | "floor", readonly status: ProcessStatus, readonly self: Build) {
    const theirs = status.version === undefined ? "an older terafactory that does not record its build" : `terafactory ${status.version} from ${status.root ?? "an unknown install"}`;
    super(`the ${other} (pid ${status.pid} on ${status.host}) runs ${theirs}, and this is terafactory ${self.version} from ${self.root}; both write the same runtime, so stop the ${other} and start it again from this install`);
    this.name = "BuildMismatchError";
  }
}

/** Throws BuildMismatchError when `status` (a live line or floor) runs a different build from this process. */
export function assertSameBuild(other: "line" | "floor", status: ProcessStatus | null, self: Build = thisBuild()): void {
  if (status === null) return;
  if (status.version !== self.version || status.root !== self.root) throw new BuildMismatchError(other, status, self);
}

const FLOOR_FILE = "floor.json";

export interface FloorStatus extends ProcessStatus {
  readonly schema_version: 1;
  readonly started_at: string;
  readonly version: string;
  readonly root: string;
}

export function floorStatusPath(consumerRoot: string): string {
  return join(runtimeDir(consumerRoot), FLOOR_FILE);
}

export function readFloorStatus(consumerRoot: string): FloorStatus | null {
  return readLiveStatus<FloorStatus>(floorStatusPath(consumerRoot));
}

/** Records this floor process; the returned function removes the record if it is still this process's. */
export function writeFloorStatus(consumerRoot: string, now: Date): () => void {
  const status: FloorStatus = { schema_version: 1, pid: process.pid, host: hostname(), started_at: now.toISOString(), ...thisBuild() };
  // A floor opened on a project that has never run has no runtime directory yet.
  mkdirSync(runtimeDir(consumerRoot), { recursive: true });
  atomicWriteFileSync(floorStatusPath(consumerRoot), `${JSON.stringify(status, null, 2)}\n`);
  return () => {
    if (readFloorStatus(consumerRoot)?.pid === process.pid) rmSync(floorStatusPath(consumerRoot), { force: true });
  };
}
