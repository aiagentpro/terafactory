// A read-only answer from the project's own agent: the
// agent works in a session that may read but not write, on a throwaway
// worktree of the default branch under .terafactory/runtime/drafts, with its
// prompt and answer kept beside it as the record of what it was asked and
// said. A person approves whatever it drafts before anything is written.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { HarnessClient } from "../harness/harness-client.ts";
import type { LiveUnits } from "../loop/orchestrator.ts";
import type { SessionSandbox } from "../runtime/runner/runner.ts";
import { redactText } from "../harness/redaction.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// How much of a failed session's last words the person is shown.
const FAILURE_DETAIL_MAX = 500;

export interface ReadOnlyAgent {
  /** The project's agent, in a session that may read but not write (autonomy low, no commands). */
  readonly harness: HarnessClient;
  readonly agent: string;
  /** The branch the throwaway worktree is made from. */
  readonly base: string;
  /** Places the session's worktree in a sandbox for the session's life and returns how to remove it; absent, the session runs on this host. */
  readonly sandbox?: (session: string, worktree: string) => () => void;
}

const UNRECORDED = { push: () => undefined, flush: () => undefined };

/**
 * A read-only agent from a client maker: on this host, or with `box` each
 * session in a sandbox of its own, its agent launched there through
 * the runner. `make` builds the client, given the live map its sessions'
 * launches are looked up in when sandboxed.
 */
export function readOnlySession(make: (live: LiveUnits | undefined) => HarnessClient, agent: string, base: string, box?: SessionSandbox): ReadOnlyAgent {
  if (!box) return { harness: make(undefined), agent, base };
  const live: LiveUnits = new Map();
  const sandbox = (session: string, worktree: string): (() => void) => {
    const ws = box.attach(worktree, base);
    live.set(session, { recorder: UNRECORDED, env: {}, launch: (command, envNames, secrets) => box.launch(ws, command, envNames, secrets) });
    return () => {
      live.delete(session);
      box.detach(ws);
    };
  };
  return { harness: make(live), agent, base, sandbox };
}

export type AgentAnswer = { readonly ok: true; readonly answer: string } | { readonly ok: false; readonly detail: string };

const git = (cwd: string, args: readonly string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });

/**
 * Asks the agent `prompt` about the repository as `base` holds it and returns
 * its final answer, redacted. `label` names the draft's folder and `task`
 * what was asked, for a failure. The worktree is removed afterwards; the
 * prompt and answer stay.
 */
export async function askReadOnly(consumerRoot: string, label: string, task: string, prompt: string, agent: ReadOnlyAgent, /** Told what the session cost, answered or not (the bootstrap meters its repairs, BOOT.12). */ onCost?: (usd: number) => void): Promise<AgentAnswer> {
  const drafts = join(runtimeDir(consumerRoot), "drafts");
  mkdirSync(drafts, { recursive: true });
  const dir = mkdtempSync(join(drafts, `${label.replace(/[^A-Za-z0-9-]/g, "_")}-`));
  const worktree = join(dir, "worktree");
  const added = git(consumerRoot, ["worktree", "add", "--detach", worktree, agent.base]);
  if (added.status !== 0) return { ok: false, detail: `could not make a workspace from ${agent.base}: ${redactText(added.stderr.trim())}` };
  const session = `draft-${label}`;
  let release: (() => void) | undefined;
  try {
    release = agent.sandbox?.(session, worktree);
    const text = redactText(prompt);
    const promptPath = join(dir, "prompt.md");
    writeFileSync(promptPath, text);
    const result = await agent.harness.run(session, worktree, promptPath, `sha256:${createHash("sha256").update(text).digest("hex")}`);
    const answer = redactText(result.final_message ?? "");
    writeFileSync(join(dir, "answer.md"), answer);
    onCost?.(result.cost.usd);
    if (result.exit_code !== 0) return { ok: false, detail: `${agent.agent} could not ${task}: ${(answer || `exit ${result.exit_code}`).slice(0, FAILURE_DETAIL_MAX)}` };
    return { ok: true, answer };
  } finally {
    release?.();
    git(consumerRoot, ["worktree", "remove", "--force", worktree]);
  }
}
