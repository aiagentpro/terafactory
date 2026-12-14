// The lines of a CI job's log that name what failed: a
// failing test, its error, the runner's counts, an Actions annotation. A
// ticket or a finding that only points at a log is one an agent in a sandbox
// cannot act on; this is what is given in its place. Redacted and bounded.

import { redactText } from "../harness/redaction.ts";
import { stripAnsi } from "./ansi.ts";

const MAX_EXCERPT_LINES = 30;
const EXCERPT_LINE_CHARS = 240;
// With no line that names a failure, the last lines of the log are what there is.
const TAIL_LINES = 15;
// A job log's lines start with the time GitHub wrote them.
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;
// Lines that name a failing test or its error, across the runners CI jobs use (Playwright, vitest, jest, pytest, Go, an Actions annotation).
const FAILURE_LINE = /^\s*(?:FAIL\b|✘|✗|×|●|❯|\d+\)\s|AssertionError|TimeoutError|Error:)|##\[error\]|\b\d+\s+(?:failed|flaky|timed out|did not run|passed)\b|^---\s+FAIL:|^E\s{3}/;

/** The lines of `log` that name a failure, in order and each once; the log's last lines when none does. */
export function failureExcerpt(log: string): string[] {
  const lines = log.split("\n").map((l) => stripAnsi(l.replace(LOG_TIMESTAMP, "")).trimEnd()).filter((l) => l.trim() !== "");
  const named: string[] = [];
  for (const l of lines) {
    if (FAILURE_LINE.test(l) && !named.includes(l)) named.push(l);
    if (named.length >= MAX_EXCERPT_LINES) break;
  }
  const chosen = named.length > 0 ? named : lines.slice(-TAIL_LINES);
  return chosen.map((l) => redactText(l).slice(0, EXCERPT_LINE_CHARS));
}
