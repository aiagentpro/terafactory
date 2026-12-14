// Native TypeScript halt-log writer for the loop (cli/src/loop/), used
// wherever the loop itself raises a HALT (e.g. an operator stop). Mirrors
// factory/adapters/runtime/halt_log.sh's `tera_halt` exactly — same file
// naming, same field order, same content_hash algorithm — so entries
// this writes verify cleanly through the existing
// cli/src/audit/chain-verifier.ts reader without any format drift
// between the bash-adapter and TypeScript-loop halt paths.

import { readdirSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { redactDeep } from "../harness/redaction.ts";
import { haltLogDir, computeEntryHash } from "./chain-verifier.ts";

// Monotonic per-process tiebreaker. chain-verifier.ts sorts entries by
// filename and assumes that order is chronological; a random suffix
// would break that (two entries in the same millisecond could sort in
// the wrong order and read back as a broken chain even though they were
// written correctly). An incrementing counter guarantees filename order
// always matches call order within this process, regardless of clock
// resolution.
let sequenceCounter = 0;

export interface HaltLogWriteInput {
  readonly failureMode: string;
  readonly traceId: string;
  readonly context: Readonly<Record<string, string>>;
}

function latestPrevHash(dir: string): string {
  if (!existsSync(dir)) return "GENESIS";
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort();
  if (files.length === 0) return "GENESIS";
  const last = readFileSync(join(dir, files[files.length - 1]!), "utf8");
  const match = /(^|\n)content_hash:\s*"?([^"\n]+)"?/.exec(last);
  return match ? match[2]! : "GENESIS";
}

function isoForFilename(date: Date): string {
  // Keeps millisecond precision (unlike the bash writer's second-granular
  // filenames) so filename order matches write order even for several
  // entries written in quick succession.
  return date.toISOString().replace(/:/g, "-");
}

/** Writes one hash-chained halt-log entry; returns its file path. */
export function writeHaltLogEntry(consumerRoot: string, input: HaltLogWriteInput): string {
  const dir = haltLogDir(consumerRoot);
  mkdirSync(dir, { recursive: true });

  const now = new Date();
  // The sequence suffix guarantees a unique, correctly-ordered filename
  // even when two entries share a trace_id and land in the same
  // millisecond (e.g. stopLine() halting several units back to back) —
  // a filename collision would silently overwrite the earlier entry and
  // break the chain, which an audit log must never do.
  const haltId = `${isoForFilename(now)}-${input.traceId}-${String(sequenceCounter++).padStart(6, "0")}`;
  const prevHash = latestPrevHash(dir);

  // Details carry adapter stderr (e.g. a push URL); nothing reaches the audit log unredacted (principle B.2).
  const contextLines = Object.entries(redactDeep(input.context))
    // A JSON string is a valid YAML double-quoted scalar: newlines, backslashes and quotes in a detail stay one value.
    .map(([k, v]) => `  ${k}: ${JSON.stringify(v)}\n`)
    .join("");

  const partial =
    `halt_id: "${haltId}"\n` +
    `trace_id: "${input.traceId}"\n` +
    `failure_mode: "${input.failureMode}"\n` +
    `timestamp: "${now.toISOString()}"\n` +
    `prev_content_hash: "${prevHash}"\n` +
    `context:\n${contextLines}`;

  const contentHash = computeEntryHash(partial);
  const entryPath = join(dir, `${haltId}.yaml`);
  atomicWriteFileSync(entryPath, `${partial}content_hash: "${contentHash}"\n`);
  return entryPath;
}
