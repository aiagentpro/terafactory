// One bounded attempt to resolve a rebase conflict between a certified unit
// and a default branch that moved under it (design.md §11.5 step 2).
// Parallel tickets often touch the same file; without this the first
// conflict halts the second ticket and a person redoes its work. The unit's
// change is applied on top of the new base as one change with the conflict
// markers left in the files; its builder agent is told which files conflict
// and what each side changed; the loop commits the result (ADR-062). The
// merge queue then rebases again (a no-op) and runs every gate again on the
// new commit, so a wrong resolution fails its checks and is never merged.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { HarnessClient } from "../harness/harness-client.ts";
import { redactText } from "../harness/redaction.ts";
import { agentAuthor, commitAttempt } from "./attempt-commit.ts";
import type { ConflictContext } from "./merge-queue.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";

// Local git on an existing worktree; 30s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// What each side changed in one conflicted file, as the agent sees it: enough to see both intents, few enough to read.
const MAX_SIDE_DIFF_CHARS = 6_000;
// A line git writes around a conflict: `<<<<<<< `, `>>>>>>> `, or a bare `=======`.
const CONFLICT_MARKER = /^(?:<{7}(?: |$)|>{7}(?: |$)|={7}$)/m;

export interface ConflictResolverOptions {
  readonly registry: RunRegistry;
  readonly runDir: string;
  readonly unitId: string;
  readonly title: string;
  readonly defaultBase: string;
  /** The unit's builder: the agent that wrote the change resolves it. */
  readonly harness: HarnessClient;
  readonly policyDigest: string;
  readonly agent?: string;
  readonly commitAuthor?: "agent" | "repository";
  readonly writer: Writer;
  /** The station's time limit for one attempt; the session is stopped when it passes. */
  readonly timeoutMs: number;
  /** Called as the session ends, before its files are read or committed: the runner hands them back to the loop's user. */
  readonly afterSession?: () => void;
}

export class ConflictUnresolvedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictUnresolvedError";
  }
}

function git(cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string; readonly err: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.error?.message ?? "").trim() };
}

/** What one side changed in `file` since `from`, cut to MAX_SIDE_DIFF_CHARS. */
function sideDiff(worktree: string, from: string, to: string, file: string): string {
  const d = git(worktree, ["diff", "--no-color", from, to, "--", file]).out;
  return d.length > MAX_SIDE_DIFF_CHARS ? `${d.slice(0, MAX_SIDE_DIFF_CHARS)}\n… (cut)` : d;
}

function promptFor(o: ConflictResolverOptions, files: readonly string[], sides: readonly { file: string; base: string; change: string }[]): string {
  return [
    `You built ${o.unitId}: ${o.title}. ${o.defaultBase} moved since you built it, and the two now conflict.`,
    "",
    `Your change has been applied on top of the latest ${o.defaultBase}. These files contain conflict markers (<<<<<<< ${o.defaultBase}, =======, >>>>>>> your change):`,
    "",
    ...files.map((f) => `- ${f}`),
    "",
    `Resolve every marker so that both what ${o.defaultBase} changed and what your change does still hold. Change nothing else. Leave no marker in any file. The loop commits your work and runs every check again; do not commit.`,
    "",
    ...sides.flatMap((s) => [`## ${s.file}`, "", `What ${o.defaultBase} changed:`, "", "```diff", s.base || "(nothing)", "```", "", "What your change did:", "", "```diff", s.change || "(nothing)", "```", ""]),
  ].join("\n");
}

/**
 * The merge queue's `resolveConflict` for one unit: called with the worktree
 * at the unit's certified head (no rebase in progress). Leaves the branch at
 * one commit on top of `ctx.baseSha` holding the resolved change, or restores
 * it to the head it was given and throws ConflictUnresolvedError.
 */
export function conflictResolver(o: ConflictResolverOptions): (ctx: ConflictContext) => Promise<void> {
  return async (ctx) => {
    const w = ctx.worktree;
    const head = git(w, ["rev-parse", "HEAD"]).out;
    const forkPoint = git(w, ["merge-base", head, ctx.baseSha]).out;
    const restore = (): void => {
      git(w, ["reset", "-q", "--hard", head]);
    };
    try {
      if (!git(w, ["reset", "-q", "--hard", ctx.baseSha]).ok) throw new ConflictUnresolvedError(`could not move ${o.unitId}'s worktree to ${ctx.baseSha}`);
      // Exit status 1 is the conflict itself; the files say where.
      git(w, ["merge", "--squash", "--no-commit", head]);
      const conflicted = git(w, ["diff", "--name-only", "--diff-filter=U"]).out.split("\n").filter((f) => f !== "");
      const message = `${o.unitId}: ${o.title} (rebased on ${o.defaultBase})`;
      const author = o.agent && o.commitAuthor !== "repository" ? agentAuthor(o.agent) : undefined;
      if (conflicted.length === 0) {
        // Replayed commit by commit it conflicted; applied as one change it does not: nothing for an agent to do.
        const c = commitAttempt(w, message, author);
        if (c.kind === "failed") throw new ConflictUnresolvedError(c.detail);
        return;
      }

      const attemptNo = (o.registry.unit(o.unitId)?.attempts_count ?? 0) + 1;
      const dir = join(o.runDir, "attempts", o.unitId, String(attemptNo));
      mkdirSync(dir, { recursive: true });
      const promptPath = join(dir, "prompt.md");
      const sides = conflicted.map((file) => ({ file, base: sideDiff(w, forkPoint, ctx.baseSha, file), change: sideDiff(w, forkPoint, head, file) }));
      writeFileSync(promptPath, redactText(promptFor(o, conflicted, sides)));

      o.registry.recordUnitEvent(o.unitId, "attempt.started", { attempt_no: attemptNo, station: "builder" }, o.writer);
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), o.timeoutMs);
      let result;
      try {
        result = await o.harness.run(o.unitId, w, promptPath, o.policyDigest, stop.signal);
      } catch (err) {
        o.registry.recordAttempt(o.unitId, { exitCode: null, terminalState: stop.signal.aborted ? "timed_out" : "failed" }, o.writer);
        throw new ConflictUnresolvedError(`the conflict-resolution attempt did not finish: ${redactText(err instanceof Error ? err.message : String(err))}`);
      } finally {
        clearTimeout(timer);
        o.afterSession?.();
      }
      o.registry.recordAttempt(o.unitId, {
        exitCode: result.exit_code, terminalState: result.terminal_state,
        cost: { tokensIn: result.cost.tokens_in, tokensOut: result.cost.tokens_out, usd: result.cost.usd, ...(result.cost.usd_reported !== undefined ? { usdReported: result.cost.usd_reported } : {}), ...(result.cost.usd_source ? { usdSource: result.cost.usd_source } : {}) },
        filesWritten: result.files_written, durationMs: result.duration_ms,
      }, o.writer);
      if (result.exit_code !== 0) throw new ConflictUnresolvedError(`the conflict-resolution attempt ended ${result.terminal_state}`);

      const marked = conflicted.filter((f) => {
        try {
          return CONFLICT_MARKER.test(readFileSync(join(w, f), "utf8"));
        } catch {
          // A file the resolution deleted holds no marker.
          return false;
        }
      });
      if (marked.length > 0) throw new ConflictUnresolvedError(`conflict markers are still in ${marked.join(", ")}`);
      const c = commitAttempt(w, `${message.replace(/\)$/, "")}, conflicts resolved, attempt ${attemptNo})`, author);
      if (c.kind !== "committed") throw new ConflictUnresolvedError(c.kind === "failed" ? c.detail : "the resolution left nothing to commit");
    } catch (err) {
      restore();
      throw err;
    }
  };
}
