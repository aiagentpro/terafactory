// The attempt transcript, written as the agent works so the floor
// can show a building unit's activity live rather than only after the turn
// ends. Every line is redacted before it touches disk (NFR-SECURITY-01), and
// the finished file is rewritten atomically so a multi-line secret split
// across lines is redacted too.

import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { redactText } from "./redaction.ts";

export interface LiveTranscript {
  /** Appends one line now. */
  readonly write: (line: string) => void;
  /** Every line so far, for the caller's own records. */
  readonly lines: readonly string[];
  /** Rewrites the whole transcript atomically and returns its path (the result's `transcript_path`). */
  readonly finish: () => string;
}

/** Starts the transcript next to the attempt's prompt (design.md §11.2 `attempts/<unit>/<n>/transcript`). */
export function liveTranscript(promptPath: string, firstLine: string, onLine?: (line: string) => void, station?: string): LiveTranscript {
  const path = join(dirname(promptPath), "transcript");
  // Which station's session this is (ADR-065): a reader of the transcript alone can tell builder from inspector.
  const lines: string[] = station ? [firstLine, `[station] ${station}`] : [firstLine];
  writeFileSync(path, redactText(lines.join("\n")) + "\n");
  // A line that arrives after finish (the agent process exiting) is kept in `lines` only: the attempt's file is final.
  let finished = false;
  return {
    write: (line) => {
      lines.push(line);
      // The same line feeds the floor's live activity: one stream, not two.
      onLine?.(line);
      if (!finished) appendFileSync(path, redactText(line) + "\n");
    },
    lines,
    finish: () => {
      finished = true;
      atomicWriteFileSync(path, redactText(lines.join("\n") + "\n"));
      return path;
    },
  };
}
