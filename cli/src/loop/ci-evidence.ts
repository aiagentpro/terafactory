// The PR's CI results as certification evidence (FR-VERIFY-01,
// W2-CERT-004, design.md §9.2). A required gate that is not a `command.*`
// gate names a check run on the git host (e.g. `ci`, a GitHub Actions job).
// Before the unit is certified the loop waits, bounded, until every such
// check has completed on the exact commit, then ingests the commit's check
// runs once. A check that never completes has no record, so the certifier
// sees it NOT_RUN and fails closed.

import { callAdapter } from "../adapters/loader.ts";
import type { TrustedPolicy } from "../certify/policy-ref.ts";
import { CHECK_RUN_NAME } from "../certify/publish.ts";
import { ingestCheckRuns, type HostCheckRun } from "../evidence/ci-ingest.ts";
import { gateProducer } from "./gate-producer.ts";
import { namesGate } from "./checks.ts";
import { EvidenceStore } from "../evidence/store.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { EvidenceSubject } from "./merge-queue.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { Writer } from "./state-machine.ts";

// A CI run takes minutes; 15s keeps the line responsive without hammering the host API.
export const DEFAULT_CI_POLL_INTERVAL_MS = 15_000;
// 80 polls at 15s is 20 minutes, longer than the sandbox CI job's own 10-minute limit.
export const DEFAULT_CI_MAX_POLLS = 80;
// One host API call; matches the loader's default adapter budget.
const CHECK_RUNS_TIMEOUT_MS = 60_000;

/** The trusted policy's required gates the git host answers for: every one terafactory does not produce itself. */
export function ciGateIds(policy: TrustedPolicy, notApplicable: readonly string[] = []): readonly string[] {
  return policy.config.certify.required_gates.filter((id) => gateProducer(policy, id) === "host" && !notApplicable.includes(id));
}

export interface CiEvidenceOptions {
  readonly policy: TrustedPolicy;
  readonly consumerRoot: string;
  /** A clone whose `origin` is the git host repository (the unit's worktree). */
  readonly repoRoot: string;
  readonly gitHost: string;
  readonly subject: EvidenceSubject;
  readonly registry: RunRegistry;
  readonly writer: Writer;
  readonly unitId: string;
  readonly attemptNo: number;
  /** Required CI gates whose workflow this change's files do not start (ci-path-filter.ts): not waited for. */
  readonly notApplicable?: readonly string[];
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type CiEvidence =
  | { readonly kind: "collected"; readonly records: readonly EvidenceRecord[]; readonly missing: readonly string[] }
  | { readonly kind: "not_configured" };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Whether a gate's runs on the commit have answered: every one of them finished
 * (a reusable workflow's jobs all count), and one that was not cancelled among
 * them, unless nothing else is left to wait on (ADR-097): a run cancelled for a
 * newer one is waited past, never taken as the gate's answer while that runs.
 */
export function gateAnswered(runs: readonly Pick<HostCheckRun, "status" | "conclusion">[]): boolean {
  return runs.length > 0 && runs.every((r) => r.status === "completed");
}

/**
 * Waits until every CI gate of the policy has a completed check run on
 * `subject.commit` (or the poll budget runs out), then writes one evidence
 * record per completed run and a `gate.finished` event per record. Returns
 * the records and the CI gates still without a completed run. Throws
 * CiIngestError (`checks_unavailable`) when the host cannot be read.
 */
export async function collectCiEvidence(opts: CiEvidenceOptions): Promise<CiEvidence> {
  const gates = ciGateIds(opts.policy, opts.notApplicable);
  if (gates.length === 0) return { kind: "collected", records: [], missing: [] };
  const maxPolls = opts.maxPolls ?? DEFAULT_CI_MAX_POLLS;
  let missing: readonly string[] = gates;
  for (let poll = 0; poll < maxPolls && missing.length > 0; poll++) {
    if (poll > 0) await sleep(opts.pollIntervalMs ?? DEFAULT_CI_POLL_INTERVAL_MS);
    const listed = await callAdapter({
      category: "git", impl: opts.gitHost, fn: "tera_git_commit_check_runs", args: [opts.subject.commit], repoRoot: opts.repoRoot, timeoutMs: CHECK_RUNS_TIMEOUT_MS,
      ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env !== undefined ? { env: opts.env } : {}),
    });
    const body = listed.parsed as { ok?: boolean; reason?: string; check_runs?: HostCheckRun[] } | undefined;
    if (body?.ok === false && body.reason === "not_configured") return { kind: "not_configured" };
    // A transient listing failure is retried; ingestCheckRuns below raises it typed if it persists.
    if (body?.ok !== true) continue;
    missing = gates.filter((g) => !gateAnswered((body.check_runs ?? []).filter((r) => r.head_sha === opts.subject.commit && namesGate(r.name, g))));
  }
  const ingested = await ingestCheckRuns({
    repoRoot: opts.repoRoot,
    store: new EvidenceStore({ repoRoot: opts.consumerRoot, commitCopy: opts.policy.config.evidence.commit }),
    gitHost: opts.gitHost,
    subject: opts.subject,
    runId: opts.registry.run.run_id,
    unitId: opts.unitId,
    traceId: opts.registry.runTraceId,
    attemptNo: opts.attemptNo,
    policyDigest: opts.policy.digest,
    requiredGates: opts.policy.config.certify.required_gates,
    freshnessTtlS: opts.policy.config.certify.freshness_ttl_s,
    ignoreNames: [CHECK_RUN_NAME],
    reports: opts.policy.config.certify.ci_reports,
    ...(opts.terafactoryRoot !== undefined ? { adapterRoot: opts.terafactoryRoot } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
  });
  if (ingested.kind === "not_configured") return ingested;
  for (const r of ingested.records) opts.registry.recordUnitEvent(opts.unitId, "gate.finished", { gate_id: r.gate_id, outcome: r.outcome, evidence_id: r.evidence_id }, opts.writer, r.attempt_no);
  return { kind: "collected", records: ingested.records, missing };
}
