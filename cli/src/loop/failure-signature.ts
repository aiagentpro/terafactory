// What makes two failures "the same" (ACQA-12, ACQA-101): the gates that
// failed and the failure's own words, with what changes between runs of one
// failure (counts of time, addresses, ids, temporary paths, line numbers)
// taken out. Equal signatures on consecutive attempts mean the builder's
// change did not move the failure, so another attempt is unlikely to.

import { createHash } from "node:crypto";

const VOLATILE: readonly [RegExp, string][] = [
  [/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s:'"]+/g, "<tmp>"],
  [/\b0x[0-9a-f]+\b/gi, "<hex>"],
  [/\b[0-9a-f]{7,40}\b/g, "<sha>"],
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<time>"],
  [/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds|m|min)\b/gi, "<duration>"],
  [/\b(?:line|:)\d+\b/g, "<line>"],
  [/\b\d+\b/g, "<n>"],
];

/** A short digest of a failure: its failed gates and its text with the run-to-run noise removed. */
export function failureSignature(gates: readonly string[], feedback: string): string {
  let text = feedback.toLowerCase();
  for (const [re, to] of VOLATILE) text = text.replace(re, to);
  text = text.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(`${[...gates].sort().join(",")}\n${text}`).digest("hex").slice(0, 16);
}

// Run-to-run noise in a proof's observation that is never a value the proof checks: durations, clock times, process ids.
const RUN_NOISE: readonly [RegExp, string][] = [
  ...VOLATILE.slice(0, 5),
  [/\b\d{10,}\b/g, "<epoch>"],
  [/"(?:pid|hostname|time)":\s*(?:"[^"]*"|\d+)/g, "<run>"],
];

/**
 * Whether two observations of one proof say the same thing (ADR-097): equal once the run's own noise is out
 * (timings, timestamps, ids), but never once a number the proof compares moved, which is the change moving it.
 */
export function sameObservation(a: string, b: string): boolean {
  const key = (t: string): string => RUN_NOISE.reduce((s, [re, to]) => s.replace(re, to), t).replace(/\s+/g, " ").trim();
  return key(a) === key(b);
}
