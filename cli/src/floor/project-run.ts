// A project's own records that belong to no ticket (its sessions, its setup
// choices) each land on a run of their own, made with the first record and
// kept by a pointer under the runtime folder, so they are chained and
// shipped like every other run (ADR-051, ADR-080).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { RunRegistry } from "../loop/run-registry.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";

/** The run named `name` of the repository at `root`: made with its first record, then every one lands on it. */
export function projectRun(root: string, name: string): string {
  const dir = join(runtimeDir(root), name);
  const pointer = join(dir, `${name}-run-id`);
  const known = existsSync(pointer) ? readFileSync(pointer, "utf8").trim() : "";
  if (known && existsSync(join(runtimeDir(root), "runs", known))) return known;
  const runId = newTraceId();
  RunRegistry.create(join(runtimeDir(root), "runs", runId), name, { kind: "system", component: name }, undefined, { runId });
  mkdirSync(dir, { recursive: true });
  writeFileSync(pointer, `${runId}\n`, { mode: 0o600 });
  return runId;
}
