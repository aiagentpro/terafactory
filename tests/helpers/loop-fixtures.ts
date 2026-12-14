// Shared by the loop's verify-and-certify tests, open and extension-supplied alike.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";

export const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

/** An agent that, on its n-th turn, runs `turns[n-1]` against the worktree; it records every prompt it was handed. */
export function scriptedAgent(turns: readonly ((worktree: string) => void)[]): HarnessClient & { readonly prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  let worktree = "";
  const turn = (promptPath: string) => {
    prompts.push(readFileSync(promptPath, "utf8"));
    turns[Math.min(prompts.length, turns.length) - 1]!(worktree);
  };
  return {
    prompts,
    run: async (unitId, w, promptPath, digest) => {
      worktree = w;
      turn(promptPath);
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => {
      turn(promptPath);
      return none.resume(id, promptPath);
    },
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

export const write = (content: string) => (worktree: string) => writeFileSync(join(worktree, "built.txt"), `${content}\n`);

export function unitEvents(root: string, type: string): Record<string, unknown>[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((run) => readEventLog(join(runs, run, "events.jsonl")).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>));
}

export function certificates(root: string): string[] {
  const dir = join(root, ".terafactory", "certificates");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json") && !f.endsWith(".intoto.json"));
}
