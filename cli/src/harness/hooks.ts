// The agent's own hook system, routed into the event log (design.md
// §11.1 step 2). For each unit the loop writes one forwarding script under
// .terafactory/runtime/hooks/<agent>/<unit>/ (runtime state, never shipped)
// and gives the agent process its path as TERA_HOOK_INGEST; whatever the
// agent's hooks send it becomes a typed harness.hook or harness.activity event.

import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { terafactoryRoot } from "../adapters/loader.ts";

export const HOOK_INGEST_ENV = "TERA_HOOK_INGEST";

/** `.terafactory/runtime/hooks/<agent>/<unit>/`. */
export function hookDir(consumerRoot: string, agent: string, unitId: string): string {
  return join(runtimeDir(consumerRoot), "hooks", agent, unitId);
}

// Single-quoted for bash; identifiers here are already restricted, but a quote in one must never break out.
const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Writes the unit's forwarding script and returns the environment the agent
 * process gets: TERA_HOOK_INGEST, the script to call with a hook's JSON on
 * stdin (and `--hook <name>` for a named hook).
 */
export function writeHookConfig(consumerRoot: string, agent: string, unitId: string, runId: string): Readonly<Record<string, string>> {
  const dir = hookDir(consumerRoot, agent, unitId);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "ingest");
  const bin = join(terafactoryRoot(), "cli", "bin", "terafactory.mjs");
  writeFileSync(script, [
    "#!/usr/bin/env bash",
    `# Forwards ${unitId}'s agent hook events to terafactory. Written per unit; removed when the unit's attempt ends.`,
    "set -euo pipefail",
    `cd ${sq(consumerRoot)}`,
    `exec ${sq(process.execPath)} ${sq(bin)} hooks ingest --run ${sq(runId)} --unit ${sq(unitId)} --agent ${sq(agent)} "$@"`,
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  return { [HOOK_INGEST_ENV]: script };
}

/** Removes the unit's hook configuration once its attempt ended, so no stale hook writes into a finished unit. */
export function removeHookConfig(consumerRoot: string, agent: string, unitId: string): void {
  rmSync(hookDir(consumerRoot, agent, unitId), { recursive: true, force: true });
}
