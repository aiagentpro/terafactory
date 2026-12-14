// Session provenance record (W9-PROV-001, FR-PROV-01, design.md §9.10,
// ADR-058): one record per attempt, written by the loop from what the runner
// observed, never from what the agent says about itself. Its digest is bound
// into the certificate's `provenance` block, so "which agent, model, prompt
// and instructions made this change, and where a person stepped in" is
// signed with the verdict.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { canonicalJson } from "../runtime/canonical-json.ts";
import { newUlid } from "../runtime/ulid.ts";
import { contractValidator, describeContractErrors } from "../schema/contracts.ts";
import type { HarnessClientResult } from "../types/generated/harness-result.ts";
import type { SessionProvenanceRecord as Provenance } from "../types/generated/provenance.ts";
import type { InspectionInput } from "../certify/certifier.ts";
import type { SessionIdentity } from "../certify/label.ts";

export class ProvenanceError extends Error {
  readonly failureMode = "provenance_invalid";
}

type AgentId = NonNullable<Provenance["agent"]>["id"];
type RunnerKind = NonNullable<NonNullable<Provenance["runner"]>["kind"]>;
type IsolationLevel = NonNullable<NonNullable<Provenance["runner"]>["isolation"]>;
type ActorKind = NonNullable<Provenance["interventions"]>[number]["actor"]["kind"];

export interface ProvenanceInputs {
  readonly unitId: string;
  readonly attemptNo: number;
  readonly runId: string;
  readonly traceId: string;
  /** The agent the policy ran (`factory.harness`); absent for `auto` until routing records its choice. */
  readonly agent?: AgentId;
  readonly result: HarnessClientResult;
  /** The prompt file the attempt ran with, as written to disk (redacted). */
  readonly promptPath: string;
  readonly workflowDigest?: string;
  readonly policyDigest: string;
  /** The ticket's class at dispatch, for outcome telemetry. */
  readonly ticketClass?: string;
  /** The permission tier the session ran under. */
  readonly permissionTier?: "low" | "medium" | "high";
  /** The command allowlist and write scope the session ran under. */
  readonly allowedCommands?: readonly string[];
  readonly writeScope?: readonly string[];
  /** The context providers the session was given (FR-CONTEXT-01). */
  readonly contextProviders?: readonly string[];
  /** The headings of the lessons the attempt's instructions carried. */
  readonly lessons?: readonly string[];
  /** The station whose session this was; the certifier compares builder and inspector records. */
  readonly station?: string;
  /** The runner, and the isolation level its session ran under (ADR-092). */
  readonly runner: { readonly kind: RunnerKind; readonly isolation?: IsolationLevel; readonly environmentId: string; readonly imageDigest?: string };
  readonly commits: readonly { readonly sha: string; readonly message: string }[];
  /** The files the attempt's commit changed, as git reports them; preferred over what the agent's events suggested. */
  readonly filesWritten?: readonly string[];
  readonly interventions: readonly { readonly actor: { readonly kind: ActorKind; readonly id: string }; readonly action: string; readonly ts: string }[];
  readonly now?: () => number;
}

const sha256 = (bytes: string | Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/**
 * Tool calls counted from the redacted transcript both clients write: Codex
 * logs each finished command and file change once, ACP each tool call once
 * (acp-client.ts); a request the allowlist or the permission tier refused is
 * logged `-> decline (…)` or `-> cancelled`.
 */
export function toolCallSummary(transcript: string): { count: number; by_kind: Record<string, number>; blocked_by_policy: number } {
  const byKind: Record<string, number> = {};
  let blocked = 0;
  for (const line of transcript.split("\n")) {
    const kind = line.startsWith("[command] ") ? "command" : line.startsWith("[file-change] ") ? "file_change" : line.startsWith("[tool-call] ") ? "tool_call" : null;
    if (kind) byKind[kind] = (byKind[kind] ?? 0) + 1;
    if (/ -> (decline|cancelled)\b/.test(line)) blocked += 1;
  }
  return { count: Object.values(byKind).reduce((n, c) => n + c, 0), by_kind: byKind, blocked_by_policy: blocked };
}

/** `attempts/<unit>/<n>/provenance-attempt-<attempt>.json`, next to the prompt the attempt ran with. */
export function provenancePath(promptPath: string, attemptNo: number): string {
  return join(dirname(promptPath), `provenance-attempt-${attemptNo}.json`);
}

/** Builds and validates the record; throws ProvenanceError if it would not satisfy provenance.schema.yaml. */
export function buildProvenanceRecord(i: ProvenanceInputs): Provenance {
  const transcript = i.result.transcript_path && existsSync(i.result.transcript_path) ? readFileSync(i.result.transcript_path) : null;
  const record: Provenance = {
    schema_version: 1,
    provenance_id: newUlid({ now: i.now ?? Date.now }),
    unit_id: i.unitId,
    attempt_no: i.attemptNo,
    run_id: i.runId,
    trace_id: i.traceId,
    ...(i.station ? { station: i.station } : {}),
    session_id: i.result.session_id,
    completeness: "complete",
    ...(i.agent || i.result.agent || i.result.agent_version || i.result.protocol
      ? { agent: { ...(i.agent ?? i.result.agent ? { id: (i.agent ?? i.result.agent)! } : {}), ...(i.result.agent_version ? { version: i.result.agent_version } : {}), ...(i.result.protocol ? { protocol: i.result.protocol } : {}) } }
      : {}),
    ...(i.result.model ? { model: { ...i.result.model } } : {}),
    ...(i.result.model_asked ? { model_asked: { ...i.result.model_asked } } : {}),
    runner: { kind: i.runner.kind, ...(i.runner.isolation ? { isolation: i.runner.isolation } : {}), environment_id: i.runner.environmentId, ...(i.runner.imageDigest ? { image_digest: i.runner.imageDigest } : {}) },
    inputs: {
      ...(existsSync(i.promptPath) ? { prompt_digest: sha256(readFileSync(i.promptPath)) } : {}),
      ...(i.workflowDigest ? { workflow_digest: i.workflowDigest } : {}),
      policy_digest: i.policyDigest,
      ...(i.ticketClass ? { ticket_class: i.ticketClass } : {}),
      ...(i.permissionTier ? { permission_tier: i.permissionTier } : {}),
      ...(i.result.agent_settings ? { agent_settings: i.result.agent_settings } : {}),
      ...(i.allowedCommands ? { allowed_commands: [...i.allowedCommands] } : {}),
      ...(i.writeScope ? { write_scope: [...i.writeScope] } : {}),
      ...(i.contextProviders && i.contextProviders.length > 0 ? { context_providers: i.contextProviders.map((id) => ({ id })) } : {}),
      ...(i.lessons && i.lessons.length > 0 ? { lessons: [...i.lessons] } : {}),
    },
    execution: {
      ...(transcript ? { transcript_digest: sha256(transcript) } : {}),
      tool_calls: toolCallSummary(transcript?.toString("utf8") ?? ""),
      files_written: [...new Set(i.filesWritten ?? i.result.files_written)].sort(),
      commits: i.commits.map((c) => ({ sha: c.sha, message_digest: sha256(c.message) })),
      cost: { tokens_in: i.result.cost.tokens_in, tokens_out: i.result.cost.tokens_out, usd: i.result.cost.usd, ...(i.result.cost.usd_source ? { usd_source: i.result.cost.usd_source } : {}), duration_ms: i.result.duration_ms },
    },
    interventions: i.interventions.map((v) => ({ actor: { kind: v.actor.kind, id: v.actor.id }, action: v.action, ts: v.ts })),
  };
  const check = contractValidator().check("provenance.schema.yaml", record);
  if (!check.ok) throw new ProvenanceError(`provenance record violates provenance.schema.yaml: ${describeContractErrors(check.errors)}`);
  return record;
}

/** Writes the record as canonical JSON and returns its path and the digest the certificate binds. */
export function writeProvenanceRecord(i: ProvenanceInputs, record: Provenance = buildProvenanceRecord(i)): { readonly path: string; readonly digest: string; readonly record: Provenance } {
  const path = provenancePath(i.promptPath, i.attemptNo);
  const bytes = canonicalJson(record);
  atomicWriteFileSync(path, bytes);
  return { path, digest: sha256(bytes), record };
}

export interface StoredProvenance {
  readonly record: Provenance;
  readonly digest: string;
}

/** Every attempt record of a unit in a run, with the digest a certificate binds. */
export function storedFor(runDir: string, unitId: string): StoredProvenance[] {
  const dir = join(runDir, "attempts", unitId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((attemptDir) => {
    const full = join(dir, attemptDir);
    if (!/^\d+$/.test(attemptDir) || !existsSync(full)) return [];
    return readdirSync(full).filter((f) => /^provenance-attempt-\d+\.json$/.test(f)).map((f) => {
      const bytes = readFileSync(join(full, f), "utf8");
      return { record: JSON.parse(bytes) as Provenance, digest: sha256(bytes) };
    });
  });
}

/** The unit's newest attempt record: the attempt whose work is being certified. Null before any attempt finished. */
export function latestProvenance(runDir: string, unitId: string): StoredProvenance | null {
  return storedFor(runDir, unitId).sort((a, b) => b.record.attempt_no - a.record.attempt_no)[0] ?? null;
}

/** The record a certificate names by digest; null when it is not in this checkout, or its bytes changed. */
export function provenanceByDigest(runDir: string, unitId: string, digest: string): Provenance | null {
  return storedFor(runDir, unitId).find((s) => s.digest === digest)?.record ?? null;
}

/** The inspector session's record, next to its prompt under `runs/<run>/inspection/<unit>/`. */
export function inspectorProvenancePath(runDir: string, unitId: string): string {
  return join(runDir, "inspection", unitId, "provenance-attempt-1.json");
}

/** An agent session as the certifier compares it: the agent, its model's vendor and its session id, from its own record. */
export function sessionIdentityOf(r: Provenance): SessionIdentity | null {
  if (!r.agent?.id) return null;
  return { agent: r.agent.id, ...(r.model?.provider ? { provider: r.model.provider } : {}), ...(r.session_id ? { session_id: r.session_id } : {}) };
}

/** The unit's newest builder session and its inspector session, for the certifier to recompute independence from. */
export function inspectionInputFor(runDir: string, unitId: string): InspectionInput {
  const builder = latestProvenance(runDir, unitId)?.record;
  const path = inspectorProvenancePath(runDir, unitId);
  const inspector = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Provenance) : undefined;
  return { builder: builder ? sessionIdentityOf(builder) : null, inspector: inspector ? sessionIdentityOf(inspector) : null };
}

/**
 * Whether the attempt ran on another model or reasoning effort than policy
 * asked for, from its own record: what was asked, next to what the
 * agent reported. Null when nothing was asked, or when the agent ran as
 * asked. A value the agent did not report cannot be shown to match, so it
 * counts as not as asked.
 */
export function modelMismatch(r: Provenance): { readonly asked: string; readonly ran: string } | null {
  const asked = r.model_asked;
  if (!asked || (!asked.name && !asked.reasoning_effort)) return null;
  const ran = r.model ?? {};
  const differs = (asked.name !== undefined && ran.name !== asked.name) || (asked.reasoning_effort !== undefined && ran.reasoning_effort !== asked.reasoning_effort);
  if (!differs) return null;
  const words = (m: { name?: string; reasoning_effort?: string }): string => [m.name ? `model ${m.name}` : "", m.reasoning_effort ? `reasoning effort ${m.reasoning_effort}` : ""].filter(Boolean).join(" at ") || "an unreported model";
  return { asked: words(asked), ran: words(ran) };
}

/**
 * The model each agent last ran with on its own default (no model asked), from the
 * attempt records under `runsDir`, newest first; for Settings to say what the default was.
 */
export function agentDefaults(runsDir: string): Record<string, { readonly name?: string; readonly reasoning_effort?: string }> {
  if (!existsSync(runsDir)) return {};
  const seen: { agent: string; at: number; model: { name?: string; reasoning_effort?: string } }[] = [];
  for (const run of readdirSync(runsDir)) {
    const attempts = join(runsDir, run, "attempts");
    if (!existsSync(attempts)) continue;
    for (const unit of readdirSync(attempts)) {
      for (const n of readdirSync(join(attempts, unit)).filter((d) => /^\d+$/.test(d))) {
        for (const f of readdirSync(join(attempts, unit, n)).filter((x) => /^provenance-attempt-\d+\.json$/.test(x))) {
          const path = join(attempts, unit, n, f);
          const r = JSON.parse(readFileSync(path, "utf8")) as Provenance;
          if (r.agent?.id && r.model && !r.model_asked) seen.push({ agent: r.agent.id, at: statSync(path).mtimeMs, model: { ...(r.model.name ? { name: r.model.name } : {}), ...(r.model.reasoning_effort ? { reasoning_effort: r.model.reasoning_effort } : {}) } });
        }
      }
    }
  }
  const out: Record<string, { name?: string; reasoning_effort?: string }> = {};
  for (const s of seen.sort((a, b) => b.at - a.at)) if (!out[s.agent]) out[s.agent] = s.model;
  return out;
}
