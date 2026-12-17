// Audit-chain integrity verifier. Walks .terafactory/runtime/halt-log/
// entries, validates the prev_content_hash → content_hash chain.
//
// Per factory/guardrails.md §7.6: "Chain corruption raises
// audit_chain_broken and HALTs the install — no further runs until
// operator runs `terafactory audit --verify`."
//
// Used by:
//  - `terafactory doctor` (informational check)
//  - workflow runner pre-action gate (HALT when broken)
//  - eventual `terafactory audit --verify` operator command

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface HaltEntry {
  readonly halt_id?: string;
  readonly trace_id?: string;
  readonly workflow?: string;
  readonly phase?: string;
  readonly failure_mode?: string;
  readonly timestamp?: string;
  readonly content_hash?: string;
  readonly prev_content_hash?: string;
  readonly context?: Record<string, unknown>;
}

export type VerificationStatus =
  | "ok"
  | "no-chain"
  | "broken-link"
  | "hash-mismatch"
  | "malformed-entry";

export interface ChainBreak {
  readonly file: string;
  readonly status: Exclude<VerificationStatus, "ok" | "no-chain">;
  readonly detail: string;
}

export interface ChainVerificationResult {
  readonly status: VerificationStatus;
  readonly entriesChecked: number;
  readonly breaks: readonly ChainBreak[];
  readonly chainTipHash?: string;
}

const GENESIS = "GENESIS";

export function haltLogDir(consumerRoot: string): string {
  return join(consumerRoot, ".terafactory", "runtime", "halt-log");
}

/**
 * Recompute a halt entry's content_hash. We canonicalize by
 * stripping `content_hash` (since it's what we're computing) and
 * SHA-256-hashing the remaining YAML.
 *
 * Implementation note: this matches `tera_halt`'s shasum approach
 * in adapters/runtime/halt_log.sh — the bash version hashes the
 * `<entry>.partial` file (entry without content_hash). We mirror
 * that exactly: parse the file, drop content_hash, dump as YAML,
 * hash.
 */
export function computeEntryHash(rawYaml: string): string {
  // The bash writer hashes the textual partial file BEFORE the
  // content_hash line is appended. We replicate by stripping the
  // content_hash line + everything after it (since it's appended
  // last), and hashing what remains.
  //
  // We anchor on a line-start "content_hash:" so the substring
  // "prev_content_hash:" (which appears earlier) is not matched.
  const lineMatch = /(^|\n)content_hash:/.exec(rawYaml);
  const idx =
    lineMatch && lineMatch.index !== undefined
      ? lineMatch.index + (lineMatch[1] === "\n" ? 1 : 0)
      : -1;
  const partial = idx >= 0 ? rawYaml.slice(0, idx) : rawYaml;
  return createHash("sha256").update(partial, "utf8").digest("hex");
}

export function verifyChain(consumerRoot: string): ChainVerificationResult {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) {
    return { status: "no-chain", entriesChecked: 0, breaks: [] };
  }

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".yaml"))
      .sort(); // ISO-prefixed filenames sort chronologically
  } catch {
    return { status: "no-chain", entriesChecked: 0, breaks: [] };
  }

  if (files.length === 0) {
    return { status: "no-chain", entriesChecked: 0, breaks: [] };
  }

  const breaks: ChainBreak[] = [];
  let expectedPrev = GENESIS;
  let chainTipHash: string | undefined;

  for (const filename of files) {
    const path = join(dir, filename);
    let raw: string;
    let parsed: HaltEntry;
    try {
      raw = readFileSync(path, "utf8");
      parsed = parseYaml(raw) as HaltEntry;
    } catch (err) {
      breaks.push({
        file: filename,
        status: "malformed-entry",
        detail: `cannot parse: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (!parsed || typeof parsed !== "object") {
      breaks.push({
        file: filename,
        status: "malformed-entry",
        detail: "not a YAML mapping",
      });
      continue;
    }

    const declaredPrev = parsed.prev_content_hash ?? GENESIS;
    const declaredHash = parsed.content_hash;
    if (!declaredHash || typeof declaredHash !== "string") {
      breaks.push({
        file: filename,
        status: "malformed-entry",
        detail: "missing content_hash",
      });
      continue;
    }

    if (declaredPrev !== expectedPrev) {
      breaks.push({
        file: filename,
        status: "broken-link",
        detail: `expected prev_content_hash=${expectedPrev.slice(0, 12)}…, got ${declaredPrev.slice(0, 12)}…`,
      });
    }

    const computed = computeEntryHash(raw);
    if (computed !== declaredHash) {
      breaks.push({
        file: filename,
        status: "hash-mismatch",
        detail: `declared content_hash=${declaredHash.slice(0, 12)}…, computed=${computed.slice(0, 12)}…`,
      });
    }

    expectedPrev = declaredHash;
    chainTipHash = declaredHash;
  }

  if (breaks.length === 0) {
    return {
      status: "ok",
      entriesChecked: files.length,
      breaks: [],
      ...(chainTipHash ? { chainTipHash } : {}),
    };
  }
  // Pick the first break category as the overall status.
  const status: VerificationStatus = breaks[0]!.status;
  return {
    status,
    entriesChecked: files.length,
    breaks,
    ...(chainTipHash ? { chainTipHash } : {}),
  };
}

export function summarizeVerification(result: ChainVerificationResult): string {
  // The halt log starts at the first halt, so none is the normal state of a run that never stopped.
  if (result.status === "no-chain") return "Halt log: empty, nothing has halted";
  const lines: string[] = [
    `Audit chain: ${result.status}`,
    `Entries checked: ${result.entriesChecked}`,
  ];
  if (result.chainTipHash) {
    lines.push(`Chain tip:   ${result.chainTipHash.slice(0, 12)}…`);
  }
  if (result.breaks.length > 0) {
    lines.push(`Breaks:`);
    for (const b of result.breaks) {
      lines.push(`  ${b.file}: ${b.status} — ${b.detail}`);
    }
  }
  return lines.join("\n");
}
