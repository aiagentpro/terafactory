// The agent process's own stderr, kept per attempt (design.md
// §11.1): a Claude Code that is not signed in, a missing tool or a crash on
// launch explains itself here, where terafactory's halt reason cannot.
// Redacted like the transcript before it is written or shown.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { JsonRpcStdioSession } from "./jsonrpc-stdio.ts";
import { redactText } from "./redaction.ts";

/** Written next to the attempt's transcript. */
export const AGENT_STDERR_FILE = "agent-stderr";
/** How many of its last lines a halt caused by the agent carries in its detail and on the andon lane. */
export const HALT_OUTPUT_LINES = 5;
// An exiting agent's last stderr can trail its exit; this long is enough on a loaded machine, short enough to never hold a halt.
const STDERR_SETTLE_MS = 500;

/** The session's stderr tail, redacted, blank lines dropped. */
function redactedTail(session: JsonRpcStdioSession): string[] {
  return session.stderrTail().filter((l) => l.trim() !== "").map((l) => redactText(l));
}

/** Writes the attempt's `agent-stderr` next to its prompt when the agent wrote any; returns the redacted lines. */
export async function keepAgentStderr(session: JsonRpcStdioSession, promptPath: string, settleMs = 0): Promise<string[]> {
  if (settleMs > 0) await session.stderrSettled(settleMs);
  const lines = redactedTail(session);
  if (lines.length > 0) writeFileSync(join(dirname(promptPath), AGENT_STDERR_FILE), `${lines.join("\n")}\n`);
  return lines;
}

/** The attempt's kept stderr, or undefined when the agent wrote none. */
export function readAgentStderr(attemptDir: string): string[] | undefined {
  const path = join(attemptDir, AGENT_STDERR_FILE);
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => l !== "") : undefined;
}

/** An error from a session whose agent wrote to stderr, carrying its last lines. */
export interface WithAgentOutput {
  readonly agentOutput?: readonly string[];
}

/**
 * Adds the agent's last redacted lines to a failure from its session: in the
 * message, so the halt's detail names them, and as `agentOutput`, so the loop
 * can put them on the andon lane. The error keeps its class and failure_mode.
 */
export function withAgentOutput(err: unknown, lines: readonly string[]): unknown {
  if (!(err instanceof Error) || lines.length === 0) return err;
  const last = lines.slice(-HALT_OUTPUT_LINES);
  err.message = `${err.message}\nThe agent's last output:\n${last.join("\n")}`;
  Object.assign(err, { agentOutput: last });
  return err;
}

/** Runs one session's work, keeping the agent's stderr on every path and adding it to a failure. */
export async function recordingAgentStderr<T>(session: JsonRpcStdioSession, promptPath: string, work: () => Promise<T>): Promise<T> {
  try {
    const result = await work();
    await keepAgentStderr(session, promptPath);
    return result;
  } catch (err) {
    // Only a failing agent is waited on: a live one has not closed its stderr, and a finished turn needs no pause.
    throw withAgentOutput(err, await keepAgentStderr(session, promptPath, STDERR_SETTLE_MS));
  }
}
