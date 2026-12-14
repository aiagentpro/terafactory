// Producer-context binding (W2-CERT-002, FR-VERIFY-02, design.md §9.2).
// A record's content_hash already covers every bound field; this module
// computes the fields a producer binds (environment fingerprint, declared
// input digests) and decides whether a stored record may be reused by a
// later run.

import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { arch, platform } from "node:os";

import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import { canonicalDigest, sha256Digest } from "../runtime/canonical-json.ts";

export interface EnvironmentFacts {
  readonly os: string;
  readonly arch: string;
  /** Runtime name → version, e.g. `{ node: "22.10.0" }`. */
  readonly runtimes: Readonly<Record<string, string>>;
  /** Digest of the container image the check ran in, when it ran in one. */
  readonly container_digest?: string;
}

/** Facts about the current process's host; callers add tool runtimes and a container digest. */
export function currentEnvironment(extra: Partial<EnvironmentFacts> = {}): EnvironmentFacts {
  return {
    os: platform(),
    arch: arch(),
    ...extra,
    runtimes: { node: process.versions.node, ...extra.runtimes },
  };
}

/** `environment_id`: a stable fingerprint of os, arch, runtime versions and container digest. */
export function environmentFingerprint(facts: EnvironmentFacts): string {
  return canonicalDigest(facts);
}

/**
 * Digests declared input files (paths relative to `repoRoot`), sorted by
 * path so the same input set always binds identically. Throws when an
 * input is missing or outside the repository — an unreadable input cannot
 * be bound.
 */
export function digestInputs(repoRoot: string, paths: readonly string[]): EvidenceRecord["inputs"] {
  return [...new Set(paths)]
    .sort()
    .map((path) => {
      if (isAbsolute(path) || relative(repoRoot, join(repoRoot, path)).startsWith("..")) {
        throw new Error(`evidence input ${path} is not a path inside the repository`);
      }
      return { path_or_uri: path, digest: sha256Digest(readFileSync(join(repoRoot, path))) };
    });
}

/** What a later run would have produced; a stored record is reusable only if it matches. */
export interface ReuseContext {
  readonly subject: { readonly commit: string; readonly tree: string };
  readonly command: string;
  readonly toolVersion: string;
  readonly environmentId: string;
  readonly policyDigest: string;
  readonly inputs: EvidenceRecord["inputs"];
}

export type ReuseMismatch =
  | "subject"
  | "command"
  | "tool_version"
  | "environment"
  | "policy_digest"
  | "inputs"
  | "freshness_expired";

/**
 * Every reason `record` cannot satisfy `context` at `now` (design.md §9.2
 * reuse rule): subject, command, tool version, environment, policy digest
 * and the complete input digest set must all match, and `freshness_ttl_s`
 * must not have elapsed since `finished_at`. A TTL of 0 means "never
 * reusable" — the record only ever satisfies the run that produced it.
 * Empty result = reusable.
 */
export function reuseMismatches(record: EvidenceRecord, context: ReuseContext, now: Date): ReuseMismatch[] {
  const out: ReuseMismatch[] = [];
  if (record.subject.commit !== context.subject.commit || record.subject.tree !== context.subject.tree) out.push("subject");
  if (record.producer.command !== context.command) out.push("command");
  if (record.producer.tool.version !== context.toolVersion) out.push("tool_version");
  if (record.producer.environment_id !== context.environmentId) out.push("environment");
  if (record.producer.policy_digest !== context.policyDigest) out.push("policy_digest");
  if (inputSetKey(record.inputs) !== inputSetKey(context.inputs)) out.push("inputs");
  if (isExpired(record, now)) out.push("freshness_expired");
  return out;
}

/** True once `freshness_ttl_s` has elapsed since the record finished (TTL 0 = immediately). */
export function isExpired(record: EvidenceRecord, now: Date): boolean {
  const ttlMs = (record.freshness_ttl_s ?? 0) * 1000;
  return now.getTime() >= Date.parse(record.finished_at) + ttlMs;
}

function inputSetKey(inputs: EvidenceRecord["inputs"]): string {
  return canonicalDigest([...inputs].map((i) => `${i.path_or_uri}\u0000${i.digest}`).sort());
}
