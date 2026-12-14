// Honest provenance for a change made outside the loop (FR-PROV-02, ADR-058, design.md §9.10). A PR nobody ran through terafactory still gets a
// record, labelled `partial` when an agent can be named from what is plainly
// stated — a co-author trailer, terafactory's own "<agent> (terafactory)"
// author, the PR body's "Generated with Claude Code" marker, or the agent's
// own hook events — and `unknown` when nothing names one. It never infers an
// agent from style, and never states what it cannot recover (tool calls,
// cost, prompts): those fields are left out, not written as zero.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalJson } from "../runtime/canonical-json.ts";
import { newUlid } from "../runtime/ulid.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import { inspectionInputFor, ProvenanceError } from "./record.ts";
import type { InspectionInput } from "../certify/certifier.ts";
import type { SessionProvenanceRecord as Provenance } from "../types/generated/provenance.ts";
import type { AgentId } from "../types/generated/vocabulary.ts";

// Local git on an existing clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
const SEP = "\x1f";
const END = "\x1e";

/** Where the evidence naming an agent came from; reported with the certificate, so a reader sees why the record says what it says. */
export type ProvenanceSource = "co_author_trailer" | "terafactory_author" | "pr_body_marker" | "agent_hook";

export interface ExternalPr {
  readonly number: number;
  readonly body?: string | null;
  readonly author?: string | null;
}

export interface CaptureOptions {
  readonly repoRoot: string;
  readonly subject: { readonly commit: string; readonly base: string };
  readonly pr?: ExternalPr;
  /** Agent ids named by the agent's own hook output for this change, when a repo-level hook recorded any. */
  readonly hookAgents?: readonly AgentId[];
  readonly now?: () => number;
}

// Trailer name (case-insensitive, exact) or email that names an agent. Only identities an agent writes about itself.
const TRAILER_AGENTS: readonly { readonly agent: AgentId; readonly name?: RegExp; readonly email?: RegExp }[] = [
  { agent: "claude-code", name: /^claude( code)?$/i, email: /^noreply@anthropic\.com$/i },
  { agent: "codex", name: /^codex$/i },
  { agent: "cline", name: /^cline$/i },
  { agent: "opencode", name: /^opencode$/i },
  { agent: "kimi-code", name: /^kimi( code)?$/i },
  { agent: "dsh", name: /^(dsh|deepseek harness)$/i },
];
/** Every agent a record can name (the vocabulary's agent_id values). */
export const KNOWN_AGENTS: ReadonlySet<string> = new Set(TRAILER_AGENTS.map((a) => a.agent));
const CO_AUTHOR = /^co-authored-by:\s*(.+?)\s*<([^>]*)>\s*$/gim;
const TERAFACTORY_AUTHOR = /^(\S+) \(terafactory\)$/;
const CLAUDE_CODE_MARKER = /Generated with \[?Claude Code\]?/i;

function git(repoRoot: string, args: readonly string[]): string {
  const r = spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) throw new ProvenanceError(`git ${args.join(" ")} failed: ${(r.stderr || r.error?.message || String(r.status)).trim()}`);
  return r.stdout;
}

const sha256 = (s: string | Buffer): string => `sha256:${createHash("sha256").update(s).digest("hex")}`;

/** The agent a co-author trailer names, if it names one of the known agents exactly. */
function trailerAgent(name: string, email: string): AgentId | undefined {
  return TRAILER_AGENTS.find((a) => (a.name?.test(name.trim()) ?? false) || (a.email?.test(email.trim()) ?? false))?.agent;
}

/**
 * Reconstructs the provenance of `subject` (base..commit) from what the
 * repository and the PR plainly state. Validated against
 * provenance.schema.yaml; throws ProvenanceError on a git failure or an
 * invalid record.
 */
export function captureExternalProvenance(o: CaptureOptions): { readonly record: Provenance; readonly sources: readonly ProvenanceSource[] } {
  const log = git(o.repoRoot, ["log", `--format=%H${SEP}%an${SEP}%B${END}`, `${o.subject.base}..${o.subject.commit}`]);
  const commits = log.split(END).map((c) => c.trim()).filter(Boolean).map((c) => {
    const [sha = "", author = "", ...body] = c.split(SEP);
    return { sha, author, message: body.join(SEP) };
  });
  const found = new Map<AgentId, Set<ProvenanceSource>>();
  const note = (agent: AgentId, source: ProvenanceSource): void => {
    found.set(agent, (found.get(agent) ?? new Set()).add(source));
  };
  for (const c of commits) {
    const own = TERAFACTORY_AUTHOR.exec(c.author)?.[1];
    if (own && KNOWN_AGENTS.has(own)) note(own as AgentId, "terafactory_author");
    for (const m of c.message.matchAll(CO_AUTHOR)) {
      const agent = trailerAgent(m[1]!, m[2]!);
      if (agent) note(agent, "co_author_trailer");
    }
  }
  if (o.pr?.body && CLAUDE_CODE_MARKER.test(o.pr.body)) note("claude-code", "pr_body_marker");
  for (const agent of o.hookAgents ?? []) note(agent, "agent_hook");

  // One agent named: that agent. Several: the record cannot say which made the change, so it names none.
  const agent = found.size === 1 ? [...found.keys()][0]! : undefined;
  const sources = [...new Set([...found.values()].flatMap((s) => [...s]))].sort();
  const files = git(o.repoRoot, ["diff", "--name-only", o.subject.base, o.subject.commit]).split("\n").filter(Boolean).sort();
  const record: Provenance = {
    schema_version: 1,
    provenance_id: newUlid({ now: o.now ?? Date.now }),
    unit_id: o.pr ? `pr-${o.pr.number}` : `commit-${o.subject.commit.slice(0, 12)}`,
    attempt_no: 1,
    run_id: "external",
    trace_id: newTraceId(),
    completeness: agent ? "partial" : "unknown",
    ...(agent ? { agent: { id: agent } } : {}),
    execution: {
      files_written: files,
      commits: commits.map((c) => ({ sha: c.sha, message_digest: sha256(c.message) })),
    },
  };
  const check = contractValidator().check("provenance.schema.yaml", record);
  if (!check.ok) throw new ProvenanceError(`captured provenance fails its contract: ${describeContractErrors(check.errors)}`);
  return { record, sources };
}

/** `.terafactory/provenance/external/<commit>.json`, next to the evidence it explains; returns the path and the digest the certificate binds. */
export function writeExternalProvenance(repoRoot: string, commit: string, record: Provenance): { readonly path: string; readonly digest: string } {
  const dir = join(repoRoot, ".terafactory", "provenance", "external");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${commit}.json`);
  const bytes = canonicalJson(record);
  atomicWriteFileSync(path, bytes);
  return { path, digest: sha256(bytes) };
}

/**
 * The loop's own record for `commit`, if the change ran through the loop:
 * the newest provenance-attempt record whose commits include it. Then the
 * certificate carries that `complete` record, never a reconstruction, and
 * the inspection is recomputed from that run's builder and inspector records.
 */
export function loopProvenanceFor(repoRoot: string, commit: string): { readonly completeness: "complete"; readonly record_digest: string; readonly inspection: InspectionInput } | undefined {
  let best: { digest: string; at: string; runDir: string; unitId: string } | undefined;
  for (const { bytes, runDir, unitId } of loopProvenanceFiles(repoRoot)) {
    const rec = JSON.parse(bytes.toString("utf8")) as Provenance;
    if (!rec.execution.commits.some((c) => commit.startsWith(c.sha) || c.sha.startsWith(commit))) continue;
    const at = rec.provenance_id;
    if (!best || at > best.at) best = { digest: sha256(bytes), at, runDir, unitId };
  }
  return best ? { completeness: "complete", record_digest: best.digest, inspection: inspectionInputFor(best.runDir, best.unitId) } : undefined;
}

/** Every builder attempt record the loop wrote: `runs/<run>/attempts/<unit>/<n>/provenance-attempt-*.json`. */
function* loopProvenanceFiles(repoRoot: string): Generator<{ readonly bytes: Buffer; readonly runDir: string; readonly unitId: string }> {
  const runs = join(runtimeDir(repoRoot), "runs");
  if (!existsSync(runs)) return;
  for (const run of readdirSync(runs)) {
    const attempts = join(runs, run, "attempts");
    if (!existsSync(attempts)) continue;
    for (const unit of readdirSync(attempts)) {
      for (const n of readdirSync(join(attempts, unit))) {
        const dir = join(attempts, unit, n);
        for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => x.startsWith("provenance-attempt-")) : []) yield { bytes: readFileSync(join(dir, f)), runDir: join(runs, run), unitId: unit };
      }
    }
  }
}

/**
 * Every provenance record in the repository — the loop's and those
 * reconstructed for changes made outside it — keyed by the digest a
 * certificate's `provenance.record_digest` names, as the bytes on disk. A
 * record whose bytes changed no longer hashes to that digest, so it is
 * never matched; the caller parses and validates the one it needs.
 */
export function provenanceByRecordDigest(repoRoot: string): ReadonlyMap<string, string> {
  const external = join(repoRoot, ".terafactory", "provenance", "external");
  const files = [...loopProvenanceFiles(repoRoot)].map((f) => f.bytes)
    .concat(existsSync(external) ? readdirSync(external).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(external, f))) : []);
  return new Map(files.map((bytes) => [sha256(bytes), bytes.toString("utf8")]));
}
