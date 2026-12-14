// What every runner whose sessions run away from the loop shares: the workspace sent to the session as a tar of its files, and the
// session's answer — `terafactory session`'s result.json, transcript and
// change.patch — turned back into a harness result, with the patch applied to
// the unit's worktree here for the loop to commit and publish.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import type { HarnessClientResult } from "../../types/generated/harness-result.ts";
import { AGENT_STDERR_FILE } from "../../harness/agent-output.ts";

// Local git and tar on the unit's worktree; a minute covers a large one.
const LOCAL_TIMEOUT_MS = 60_000;
// A workspace sent to a session: large enough for any source tree, bounded so a stray build output cannot exhaust memory.
export const MAX_WORKSPACE_BYTES = 512 * 1024 * 1024;

export const sessionFailure = (message: string): Error => Object.assign(new Error(message), { failure_mode: "harness_unavailable" });

/** The files of `cwd` a session needs: `untracked` only what git does not track (the holdout tests in their copy), `all` the whole tree. */
export function workspaceFiles(cwd: string, which: "untracked" | "all"): string[] {
  const args = which === "all" ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard"] : ["ls-files", "-z", "--others", "--exclude-standard"];
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: LOCAL_TIMEOUT_MS });
  if (r.status !== 0) throw sessionFailure(`listing the workspace failed: ${r.stderr.trim()}`);
  return [...new Set(r.stdout.split("\0").filter(Boolean))].filter((f) => existsSync(join(cwd, f))).sort();
}

/** A tar of `files` under `cwd`, paths relative to it. */
export function tarOf(cwd: string, files: readonly string[]): Buffer {
  const r = spawnSync("tar", ["-cf", "-", "--null", "-T", "-"], { cwd, input: files.join("\0"), maxBuffer: MAX_WORKSPACE_BYTES, timeout: LOCAL_TIMEOUT_MS });
  if (r.status !== 0) throw sessionFailure(`packing the workspace failed: ${r.stderr.toString().trim()}`);
  return r.stdout;
}

/** Unpacks a tar into `dir`. */
export function untar(bytes: Buffer, dir: string): void {
  const r = spawnSync("tar", ["-xf", "-"], { cwd: dir, input: bytes, timeout: LOCAL_TIMEOUT_MS });
  if (r.status !== 0) throw sessionFailure(`unpacking the session's result failed: ${r.stderr.toString().trim()}`);
}

/**
 * The harness result of a session whose `terafactory session --out` is in
 * `dir`: its transcript copied next to the attempt's prompt, its patch
 * applied to `worktree`. Throws harness_unavailable when the patch does not apply.
 */
export function sessionResultFrom(dir: string, worktree: string, promptPath: string, where: string): HarnessClientResult {
  const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as HarnessClientResult;
  const transcript = join(dirname(promptPath), "transcript");
  if (existsSync(join(dir, "transcript"))) copyFileSync(join(dir, "transcript"), transcript);
  if (existsSync(join(dir, AGENT_STDERR_FILE))) copyFileSync(join(dir, AGENT_STDERR_FILE), join(dirname(promptPath), AGENT_STDERR_FILE));
  const patch = join(dir, "change.patch");
  if (existsSync(patch) && statSync(patch).size > 0) {
    const applied = spawnSync("git", ["apply", "--binary", "--whitespace=nowarn", patch], { cwd: worktree, encoding: "utf8", timeout: LOCAL_TIMEOUT_MS });
    if (applied.status !== 0) throw sessionFailure(`the change from ${where} does not apply: ${applied.stderr.trim()}`);
  }
  return { ...result, ...(existsSync(transcript) ? { transcript_path: transcript } : {}) };
}
