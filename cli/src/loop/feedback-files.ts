// A retry's whole failure, not only its tail (ADR-092, design.md
// §3.2 step 8). Each failing check's full output and the previous attempt's
// diff are written, redacted, into the unit's own session home, and the
// retry prompt names each file by the path the next session sees. The
// inspector's sessions have a home of their own, so nothing here
// reaches them; the files go with the unit's workspace.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { redactText } from "../harness/redaction.ts";
import type { FeedbackHome } from "../runtime/runner/runner.ts";

// Per file: a failing suite's whole log and a ticket-sized diff fit, and a runaway build cannot fill the unit's home.
export const FEEDBACK_FILE_MAX_BYTES = 2 * 1024 * 1024;
/** The previous attempt's change against the base, as the retry prompt names it. */
export const PREVIOUS_ATTEMPT_DIFF = "previous-attempt.diff";
// A diff of a large change still answers well within this.
const GIT_DIFF_TIMEOUT_MS = 30_000;
// Room for a large diff before git's output is cut; the file keeps only FEEDBACK_FILE_MAX_BYTES of it.
const GIT_DIFF_MAX_BUFFER = 4 * FEEDBACK_FILE_MAX_BYTES;

/** Writes files the unit's next session reads; each call gives the path that session sees. */
export interface FeedbackFiles {
  /** Writes `content`, redacted and capped, as `<attemptNo>/<name>`; the path the next session reads it at. */
  write(attemptNo: number, name: string, content: string): string;
}

/** A file name from a gate id or a fixed name: never a path out of the attempt's folder. */
const fileName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");

/** Keeps the end of text over the cap: a log's failure and a diff's last files are what a retry needs most. */
function capped(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= FEEDBACK_FILE_MAX_BYTES) return text;
  const kept = bytes.subarray(bytes.length - FEEDBACK_FILE_MAX_BYTES).toString("utf8");
  return `[the first ${bytes.length - FEEDBACK_FILE_MAX_BYTES} bytes are cut; the end follows]\n${kept}`;
}

/** Feedback files in `home`: written on this host under `home.host`, read by the session under `home.seen`. */
export function feedbackFiles(home: FeedbackHome): FeedbackFiles {
  return {
    write(attemptNo, name, content) {
      const dir = join(home.host, String(attemptNo));
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = fileName(name);
      writeFileSync(join(dir, file), capped(redactText(content)), { mode: 0o600 });
      return posix.join(home.seen, String(attemptNo), file);
    },
  };
}

/** The attempt's change against `base` (`git diff <base>...HEAD`), or undefined when git cannot say. */
export function attemptDiff(worktree: string, base: string): string | undefined {
  const run = spawnSync("git", ["diff", `${base}...HEAD`], { cwd: worktree, encoding: "utf8", timeout: GIT_DIFF_TIMEOUT_MS, maxBuffer: GIT_DIFF_MAX_BUFFER });
  if (run.status !== 0 || run.error) {
    process.stderr.write(`${JSON.stringify({ event: "feedback.diff_unavailable", failure_mode: "git_error", worktree, base, detail: redactText((run.stderr || run.error?.message || String(run.status)).trim()) })}\n`);
    return undefined;
  }
  return run.stdout;
}
