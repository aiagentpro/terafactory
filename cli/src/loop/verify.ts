// Verification and certification inside the loop (W2-CERT-001/006,
// FR-VERIFY-01, FR-CERT-01, design.md §3.2 steps 6–7, §9.2–§9.4). Each
// attempt's commit is checked by the trusted policy's local gates before
// anything is pushed; a unit that reaches verifying is certified from the
// persisted evidence by the separate certifier, which alone takes the
// verifying → certified edge.

import { spawnSync } from "node:child_process";
import { createCertifierPort } from "../certify/certify.ts";
import type { TrustedPolicy } from "../certify/policy-ref.ts";
import { commandGateIds, ENVIRONMENT_UNAVAILABLE, preCheckIds, runCommandGates, type GateExec, type StepDiagnostic, type StepResult } from "../evidence/command-gate.ts";
import { adapterGateIds, runAdapterGates } from "../evidence/adapter-gate.ts";
import { extensions } from "../extension/registry.ts";
import type { ExtensionState } from "../extension/extension.ts";
import { EvidenceStore } from "../evidence/store.ts";
import type { CertificateVerdict } from "../types/generated/vocabulary.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { CertifierPort, EvidencePort, EvidenceSubject } from "./merge-queue.ts";
import type { RunRegistry } from "./run-registry.ts";
import type { VerifyOutcome } from "./run-until-merged.ts";
import type { Writer } from "./state-machine.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import { callAdapter } from "../adapters/loader.ts";
import { pushFailure } from "./rebase-continued.ts";
import type { CiEvidence } from "./ci-evidence.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import { criterionOutcome, type TestReport } from "../evidence/test-results.ts";
import { inspectionInputFor, latestProvenance, modelMismatch } from "../provenance/record.ts";
import { HOLDOUT_GATE_ID, INSPECTION_AGENT_LIMIT, INSPECTION_AGENT_SIGNIN, draftedCriteriaDigest, runHoldoutGate, type Inspection } from "./inspection.ts";
import { HOLDOUT_RULE_GATE, HOLDOUT_TEST_GATE } from "./proof-methods.ts";
import { proofGates } from "./first-change.ts";
import { integrityFeedback, testIntegrityFindings, TEST_INTEGRITY_GATE, weakens, type IntegrityFinding } from "./test-integrity.ts";
import { explainFindings, readRemovals, removalsPath } from "./test-removals.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { runGate } from "../evidence/gate.ts";
import { currentEnvironment, environmentFingerprint, isExpired } from "../evidence/binding.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { baselineOf, compareWithBase, type Baseline, type Comparison } from "./baseline.ts";
import { comparison as comparedWithBase, type InForce } from "../certify/exception.ts";
import type { ServiceProvider } from "../runtime/runner/services.ts";
import { COMMAND_GATE_PREFIX } from "../config/checks.ts";
import { packGates, PACK_GATE_PREFIX, runPackGates } from "../packs/oracle-gate.ts";
import { draftChangeUpdates } from "../packs/drafting.ts";
import type { ReadOnlyAgent } from "../services/agent-draft.ts";
import { gateProducer } from "./gate-producer.ts";
import { ticketText } from "./traceability.ts";
import type { FeedbackFiles } from "./feedback-files.ts";
import { readFileSync } from "node:fs";

// Local rev-parse / merge-base on an existing clone; 30s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// Enough named failures to act on without reading the log; the rest are in the full output.
const FEEDBACK_FAILURES_SHOWN = 20;
// Pushing the rebased unit branch before its CI re-runs; same bound as the merge queue's push.
const PUSH_TIMEOUT_MS = 120_000;

export const VERIFIER_WRITER: Writer = { kind: "system", component: "verifier" };

// A kept document's check waiting for the change's update to be drafted (packs/eu-ai-act document-current oracle).
const UPDATE_PENDING = "update_pending";

/** Drafts, for the change, the update of each kept document whose check `gates` names (ADR-099 D5). */
async function draftPendingDocuments(ctx: UnitVerificationContext, change: { readonly base: string; readonly commit: string }, gates: readonly string[]): Promise<void> {
  const packs = (ctx.policy.config.packs ?? []).filter((p) => p.oracles.some((o) => o.document !== undefined && gates.includes(o.gate_id)));
  if (packs.length === 0) return;
  const agent = await ctx.documentAgent?.();
  for (const pack of packs) await draftChangeUpdates(pack, ctx.consumerRoot, { ...change, unitId: ctx.unitId }, agent ? { agent } : {});
}

export interface UnitVerificationContext {
  readonly policy: TrustedPolicy;
  /** The consumer repository: evidence and certificates live under its `.terafactory/`. */
  readonly consumerRoot: string;
  readonly worktree: string;
  readonly registry: RunRegistry;
  readonly unitId: string;
  /** What each extension read from the ticket, kept by extension id for its gates (a fence, captured runs and a seam, for one). */
  readonly extension?: Readonly<Record<string, ExtensionState>>;
  /** Attempts the unit spent before this pass, so evidence carries the unit's own attempt number. */
  readonly attemptsBefore: number;
  readonly gateTimeoutMs: number;
  /** Called with each certificate written for the unit (published to the git host). */
  readonly onCertificate?: (certificate: Certificate) => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
  /** The run's directory, where each attempt's provenance record is kept. */
  readonly runDir?: string;
  /** The unit's acceptance criteria as recorded at dispatch; `[]` when its ticket maps none. */
  readonly criteria?: readonly AcceptanceCriterion[];
  /** Where the unit's gates run: its runner's exec; this host when absent. */
  readonly exec?: GateExec;
  /** Starts the CI services a check needs when they do not answer (AC2). */
  readonly services?: ServiceProvider;
  /** The checks run on a network of their unit's own. */
  readonly servicesIsolated?: boolean;
  /** The project's secrets a check declares, by name. */
  readonly secrets?: (names: readonly string[]) => Readonly<Record<string, string>>;
  /** Starts a holdout copy's own services, as the base run's proofs get them. */
  readonly holdoutServices?: (copy: string) => ServiceProvider;
  /** Gates this unit was filed to fix on the default branch: their failures on its base are its own (D1). */
  readonly fixesBaseline?: readonly string[];
  /** Baseline exceptions in force for the unit, listed on its certificate (ADR-069 D3). */
  readonly exceptions?: () => readonly InForce[];
  /**
   * The local merge queue reruns every check whole on the merged revision: attempts then run only their
   * narrowed checks. Without it, an attempt whose narrowed checks pass runs them whole before it is called passed.
   */
  readonly fullInMergeQueue?: boolean;
  /** Where a failing check's full output is written for the builder's next session; absent, the retry gets the tail alone. */
  readonly feedbackFiles?: FeedbackFiles;
  /** The project's agent, read-only, to draft a kept document's update for a change (ADR-099 D5); absent, terafactory's change record alone. */
  readonly documentAgent?: () => Promise<ReadOnlyAgent | undefined>;
}

/** The PR side of a unit on a git host: how to re-run its CI checks on a rebased commit. */
export interface UnitCiContext {
  readonly gitHost: string;
  readonly branch: string;
  /** Waits for the CI gates on `subject` and ingests them (ci-evidence.ts collectCiEvidence). */
  readonly collect: (subject: EvidenceSubject) => Promise<CiEvidence>;
  readonly terafactoryRoot?: string;
}

export type Certification =
  | { readonly kind: "decided"; readonly verdict: CertificateVerdict }
  | { readonly kind: "error"; readonly failure_mode: string; readonly detail: string };

/** The unit's commit, tree and its base on the trusted policy's history. */
export function unitSubject(worktree: string, trustedCommit: string): EvidenceSubject {
  const commit = git(worktree, ["rev-parse", "HEAD"]);
  const tree = git(worktree, ["rev-parse", "HEAD^{tree}"]);
  const base = git(worktree, ["merge-base", "HEAD", trustedCommit]);
  return { commit, tree, base };
}

const gateScope = (ctx: UnitVerificationContext) => ({ consumerRoot: ctx.consumerRoot, ...(ctx.criteria ? { checks: ctx.criteria.map((c) => c.check) } : {}) });

/** The attempt's local-gate step, or undefined when the trusted policy declares no `command.*` or adapter gate. */
export function localGates(ctx: UnitVerificationContext): ((attempt: number) => Promise<VerifyOutcome>) | undefined {
  if (commandGateIds(ctx.policy).length === 0 && preCheckIds(ctx.policy).length === 0 && adapterGateIds(ctx.policy).length === 0 && packGates(ctx).length === 0 && extensions.gateIds(ctx.policy).length === 0) return undefined;
  const store = new EvidenceStore({ repoRoot: ctx.consumerRoot, commitCopy: ctx.policy.config.evidence.commit });
  return async (attempt) => {
    const gateOpts = {
      store,
      policy: ctx.policy,
      worktree: ctx.worktree,
      subject: unitSubject(ctx.worktree, ctx.policy.commit),
      runId: ctx.registry.run.run_id,
      unitId: ctx.unitId,
      traceId: ctx.registry.runTraceId,
      attemptNo: ctx.attemptsBefore + attempt,
      timeoutMs: ctx.gateTimeoutMs,
      // CI's jobs run here first, so CI never fails first on what the attempt could have seen.
      preChecks: true,
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      ...(ctx.exec ? { exec: ctx.exec } : {}),
      ...(ctx.services ? { services: ctx.services } : {}), ...(ctx.servicesIsolated ? { servicesIsolated: true } : {}), ...(ctx.secrets ? { secrets: ctx.secrets } : {}),
    };
    const finished = (rs: readonly EvidenceRecord[]): void => {
      for (const r of rs) ctx.registry.recordUnitEvent(ctx.unitId, "gate.finished", { gate_id: r.gate_id, outcome: r.outcome, evidence_id: r.evidence_id }, VERIFIER_WRITER, r.attempt_no);
    };
    // Checks run on the tests covering the change alone, run again whole in their place.
    const whole = async (narrow: readonly EvidenceRecord[]): Promise<readonly EvidenceRecord[]> => {
      if (narrow.length === 0) return [];
      const full = await runCommandGates({ ...gateOpts, only: narrow.map((r) => r.gate_id) });
      finished(full);
      return full;
    };
    const replacing = (rs: readonly EvidenceRecord[], by: readonly EvidenceRecord[]): EvidenceRecord[] => rs.map((r) => by.find((b) => b.gate_id === r.gate_id) ?? r);
    // The project's own commands, narrowed to the change where they can be, then the scanners and suites the policy requires, then its packs' oracles.
    // A change is read against its base's graph, where an extension indexed one: what it reaches is evidence on every attempt.
    let records = [...(await runCommandGates({ ...gateOpts, ...narrowTo(ctx, gateOpts.subject.base) })), ...(await runAdapterGates(gateOpts)), ...(await runPackGates(gateOpts)), ...(await extensions.runGates(gateOpts, ctx.extension ?? {}, gateScope(ctx)))];
    finished(records);
    // A check whose database or cache is down cannot judge the change, and neither can the agent fix it.
    // A pre-check that cannot run here halts nothing: CI's own run of the job still decides.
    const environment = (): VerifyOutcome | undefined => {
      // A tool the sandbox lacks is no outage to wait out: the unit goes on to its pull request and CI, the check stays INCONCLUSIVE and the certifier says how to fix it (ADR-095).
      const unmet = records.filter((r) => r.required && r.summary?.["reason"] === ENVIRONMENT_UNAVAILABLE && !Array.isArray(r.summary?.["missing_tools"]));
      return unmet.length > 0 ? { kind: "environment", detail: unmet.map((r) => `${r.gate_id}: ${String(r.summary?.["detail"] ?? "a need is not reachable")}`).join("; "), gates: unmet.map((r) => r.gate_id) } : undefined;
    };
    const down = environment();
    if (down) return down;
    // With no merge queue to run them whole, the attempt about to pass runs its narrowed checks whole, so their failures still come back to the agent.
    if (!ctx.fullInMergeQueue && !records.some((r) => r.outcome === "FAIL")) {
      records = replacing(records, await whole(records.filter((r) => r.scope === "narrow")));
      const downWhole = environment();
      if (downWhole) return downWhole;
    }
    // A change touching what a kept document covers has the document's update drafted, then its check run again (ADR-099 D5).
    const pending = records.filter((r) => r.gate_id.startsWith(PACK_GATE_PREFIX) && r.summary?.["reason"] === UPDATE_PENDING);
    if (pending.length > 0 && !records.some((r) => r.outcome === "FAIL") && gateOpts.subject.base) {
      await draftPendingDocuments(ctx, { base: gateOpts.subject.base, commit: gateOpts.subject.commit }, pending.map((r) => r.gate_id));
      const again = await runPackGates({ ...gateOpts, only: pending.map((r) => r.gate_id) });
      finished(again);
      records = replacing(records, again);
    }
    // Only a FAIL is the agent's to fix; NOT_RUN and INCONCLUSIVE are for policy to weigh at certification.
    const failing = (): EvidenceRecord[] => records.filter((r) => r.outcome === "FAIL");
    // A failure the base shows too is not the change's to fix (ADR-066 D8).
    const compare = (rs: readonly EvidenceRecord[]) => Promise.all(rs.map(async (r) => ({ record: r, ...(await againstBase(ctx, gateOpts.subject.base, r)) })));
    let compared = await compare(failing());
    // A narrow failure that the base's whole run cannot be told apart from is told by running the check whole.
    const untold = compared.filter((c) => c.record.scope === "narrow" && c.comparison.kind === "preexisting" && c.comparison.failing === undefined).map((c) => c.record);
    if (untold.length > 0) {
      records = replacing(records, await whole(untold));
      compared = await compare(failing());
    }
    const failed = compared.filter((c) => c.comparison.kind !== "preexisting");
    const preexisting = compared.filter((c) => c.comparison.kind === "preexisting");
    // A green suite can still leave a criterion unproven: its named test failed or is missing.
    const unproven = criteriaFeedback(ctx.criteria ?? [], records);
    if (failed.length === 0 && unproven === "" && preexisting.length > 0) {
      // What was compared, on record: a baseline exception is judged on it (ADR-069 D2).
      for (const c of preexisting) {
        const failing = c.comparison.kind === "preexisting" ? c.comparison.failing : undefined;
        ctx.registry.recordUnitEvent(ctx.unitId, "gate.compared_with_base", comparedWithBase(c.record.gate_id, gateOpts.subject, failing, failing ?? null, c.base ?? null), VERIFIER_WRITER, c.record.attempt_no);
      }
      return { kind: "baseline", detail: preexisting.map((c) => baselineText(c.record.gate_id, c.comparison, gateOpts.subject.base)).join("; "), gates: preexisting.map((c) => c.record.gate_id) };
    }
    // The check's whole log, already redacted in the evidence store, where the next session can read it;
    // for a scanner its whole findings report, each finding marked introduced or already on the base.
    const fullLog = (r: EvidenceRecord): string | undefined => {
      const kept = ctx.feedbackFiles ? r.artifacts?.find((a) => a.kind === "log") ?? r.artifacts?.find((a) => a.kind === "report") : undefined;
      const blob = kept ? store.blobPath(kept.digest) : undefined;
      return blob ? ctx.feedbackFiles!.write((r.attempt_no ?? gateOpts.attemptNo) + 1, `${r.gate_id}.${kept!.kind === "report" ? "json" : "log"}`, readFileSync(blob, "utf8")) : undefined;
    };
    const feedback = [failed.length > 0 ? gateFeedback(failed, fullLog) : "", unproven].filter(Boolean).join("\n\n");
    return feedback === "" ? { kind: "passed" } : { kind: "failed", feedback, gates: failed.length > 0 ? failed.map((c) => c.record.gate_id) : [...new Set((ctx.criteria ?? []).map((c) => c.check))] };
  };
}

/**
 * The attempt's holdout step (ADR-070): the inspector's tests and
 * rules on the attempt's commit, once the inspection has finished (the latest
 * one, should the builder's objection have it made again). A FAIL goes back
 * to the builder as the unmet criteria and what was observed, never a test.
 */
/** Whether a person approved the criteria the inspector drafted, as they now stand; a redraft needs approving again. */
function criteriaApprovedFor(ctx: UnitVerificationContext, written: Inspection): boolean {
  const approvedAs = `${ctx.unitId}:${draftedCriteriaDigest(written)}`;
  // An approval is written to the run's log by another writer (a person on the floor, the factory as drafted): read it as it stands.
  ctx.registry.refresh();
  return ctx.registry.unitEvents(ctx.unitId).some((e) => e.type === "operator_action" && (e.payload as { action?: string; target?: string }).action === "approve_criteria" && (e.payload as { target?: string }).target === approvedAs);
}

/** Where the inspector's proofs run on the change: the unit's exec, with the services and secrets its base run had, so a proof never fails on the change for want of them. */
export function holdoutRunsWith(ctx: Pick<UnitVerificationContext, "env" | "exec" | "holdoutServices" | "servicesIsolated" | "secrets">) {
  return {
    ...(ctx.env !== undefined ? { env: ctx.env } : {}), ...(ctx.exec ? { exec: ctx.exec } : {}),
    ...(ctx.holdoutServices ? { services: ctx.holdoutServices } : {}), ...(ctx.servicesIsolated ? { servicesIsolated: true } : {}), ...(ctx.secrets ? { secrets: ctx.secrets } : {}),
  };
}

// Inspection failures that say nothing about whether the ticket's criteria can be proven: the account's, or the unit already ended.
const INSPECTION_NOT_THE_TICKETS: ReadonlySet<string> = new Set([INSPECTION_AGENT_LIMIT, INSPECTION_AGENT_SIGNIN, "inspection.unit_ended"]);

/** True when some of the unit's criteria are proven only by the inspection. */
function provenByInspection(criteria: readonly AcceptanceCriterion[]): boolean {
  return criteria.some((c) => c.check === HOLDOUT_TEST_GATE || c.check === HOLDOUT_RULE_GATE);
}

export function holdoutGate(ctx: UnitVerificationContext, inspection: () => Promise<Inspection>, station: string): (attempt: number) => Promise<VerifyOutcome> {
  const store = new EvidenceStore({ repoRoot: ctx.consumerRoot, commitCopy: ctx.policy.config.evidence.commit });
  return async (attempt) => {
    const written = await inspection();
    // A refused credential stops the unit for a person: no proof was written, and none can be until the key is reconnected.
    if (written.kind === "failed" && written.failure_mode === INSPECTION_AGENT_SIGNIN) return { kind: "agent_signin", detail: written.detail };
    const { records, feedback, invented, erroring } = await runHoldoutGate({
      store, policy: ctx.policy, consumerRoot: ctx.consumerRoot, worktree: ctx.worktree, subject: unitSubject(ctx.worktree, ctx.policy.commit), inspection: written, station, criteriaApproved: criteriaApprovedFor(ctx, written),
      runId: ctx.registry.run.run_id, unitId: ctx.unitId, traceId: ctx.registry.runTraceId, attemptNo: ctx.attemptsBefore + attempt, timeoutMs: ctx.gateTimeoutMs,
      ...holdoutRunsWith(ctx),
      ...(ctx.runDir !== undefined ? { ticket: ticketText(ctx.runDir, ctx.unitId) } : {}),
    });
    for (const record of records) ctx.registry.recordUnitEvent(ctx.unitId, "gate.finished", { gate_id: record.gate_id, outcome: record.outcome, evidence_id: record.evidence_id }, VERIFIER_WRITER, record.attempt_no);
    // Criteria with no sound proof cannot be certified: the builder gets no feedback for them, and the PR opens with the verdict as it stands (ACQA-19, ADR-097).
    if (written.kind === "failed" && !INSPECTION_NOT_THE_TICKETS.has(written.failure_mode) && provenByInspection(ctx.criteria ?? [])) {
      return { kind: "unprovable", detail: `the inspection could not prove the ticket's criteria (${written.failure_mode}): ${written.detail}`, gates: [HOLDOUT_GATE_ID] };
    }
    // A test the sandbox could not run after the setup was retried and run in the test's own shell stops the unit once for the environment: no feedback, no attempt (ADR-095).
    // A test in a folder no runner runs (written for a runner a release has since corrected) goes back to the inspector to move, as one that cannot run does (ADR-097).
    const stuck = records.flatMap((r) => ((r.summary?.["criteria"] as { ac_id: string; reason?: string; observed?: string }[] | undefined) ?? []).filter((c) => c.reason === "tool_missing" || c.reason === "setup_failed" || c.reason === "not_configured" || c.reason === "dependency_missing" || c.reason === "host_unreachable").map((c) => ({ gate: r.gate_id, ...c })));
    const why = (reason: string | undefined): string => (reason === "tool_missing" ? "(a program it runs is not installed, or not at the version the project needs)" : reason === "not_configured" ? "(it is in a folder no runner runs: move it to where the runners in your instructions look)" : reason === "dependency_missing" ? "(a dependency the project declares is not installed where it ran)" : reason === "host_unreachable" ? "(a host it needs could not be resolved from the sandbox)" : "(installing the dependencies failed)");
    if (stuck.length > 0) return { kind: "environment", detail: `the sandbox could not run the inspection's tests: ${stuck.map((s) => `${s.ac_id} ${why(s.reason)}${s.observed ? `: ${s.observed.split("\n")[0]!.slice(0, 160)}` : ""}`).join("; ")}`, gates: [...new Set(stuck.map((s) => s.gate))] };
    const failingCriteria = records.flatMap((r) => ((r.summary?.["criteria"] as { ac_id: string; outcome?: string }[] | undefined) ?? []).filter((c) => c.outcome === "FAIL").map((c) => c.ac_id));
    return feedback === "" ? { kind: "passed" } : { kind: "failed", feedback, gates: records.filter((r) => r.outcome === "FAIL").map((r) => r.gate_id), ...(invented !== "" ? { inspectorFault: invented } : {}), ...(erroring !== "" ? { testFault: erroring } : {}), ...(failingCriteria.length > 0 ? { criteria: [...new Set(failingCriteria)] } : {}) };
  };
}

/** One `test.integrity` record for `subject`: the diff from its base to its commit, FAIL with its findings (ADR-072 D3). */
async function runIntegrityGate(ctx: UnitVerificationContext, store: EvidenceStore, subject: EvidenceSubject, attemptNo: number): Promise<{ readonly record: EvidenceRecord; readonly findings: readonly IntegrityFinding[] }> {
  let findings: IntegrityFinding[] = [];
  const record = await runGate(store, {
    trace_id: ctx.registry.runTraceId, run_id: ctx.registry.run.run_id, unit_id: ctx.unitId, attempt_no: attemptNo, gate_id: TEST_INTEGRITY_GATE,
    // The builder's commit is what it checks, as for the command gates.
    station: "builder", required: ctx.policy.config.certify.required_gates.includes(TEST_INTEGRITY_GATE), subject,
    producer: { command: "terafactory test integrity", tool: { name: "terafactory", version: terafactoryVersion() }, environment_id: environmentFingerprint(currentEnvironment()), policy_digest: ctx.policy.digest },
    inputs: [],
    freshness_ttl_s: ctx.policy.config.certify.freshness_ttl_s,
  }, async () => {
    const removals = ctx.runDir ? await readRemovals(removalsPath(ctx.runDir, ctx.unitId), terafactoryRoot()) : { kind: "none" as const };
    findings = explainFindings(testIntegrityFindings(ctx.worktree, subject.base, subject.commit), removals, ctx.criteria ?? []);
    return { outcome: findings.some(weakens) ? "FAIL" : "PASS", summary: { findings } };
  });
  return { record, findings };
}

/**
 * The attempt's test-integrity step (ADR-072 D3): recorded as `test.integrity`
 * evidence on every attempt, FAIL when the change deletes, removes or skips
 * tests. Only a required gate sends the attempt back; otherwise it is
 * evidence for policy.
 */
export function integrityGate(ctx: UnitVerificationContext): (attempt: number) => Promise<VerifyOutcome> {
  const store = new EvidenceStore({ repoRoot: ctx.consumerRoot, commitCopy: ctx.policy.config.evidence.commit });
  return async (attempt) => {
    const { record, findings } = await runIntegrityGate(ctx, store, unitSubject(ctx.worktree, ctx.policy.commit), ctx.attemptsBefore + attempt);
    ctx.registry.recordUnitEvent(ctx.unitId, "gate.finished", { gate_id: record.gate_id, outcome: record.outcome, evidence_id: record.evidence_id }, VERIFIER_WRITER, record.attempt_no);
    return record.required && record.outcome === "FAIL" ? { kind: "failed", feedback: integrityFeedback(findings, ctx.criteria ?? []), gates: [TEST_INTEGRITY_GATE] } : { kind: "passed" };
  };
}

type Step = (attempt: number) => Promise<VerifyOutcome>;

/** One outcome from several steps' (in the steps' order): an environment down decides it, then the change's failures, then a red base. */
function combined(outcomes: readonly VerifyOutcome[]): VerifyOutcome {
  // A credential the provider refused decides it first: the unit waits for a person, whatever else the pass found.
  const signin = outcomes.find((o): o is Extract<VerifyOutcome, { kind: "agent_signin" }> => o.kind === "agent_signin");
  if (signin) return signin;
  // An environment that is down decides the pass: no failure beside it can be trusted to be the change's.
  const environment = outcomes.filter((o): o is Extract<VerifyOutcome, { kind: "environment" }> => o.kind === "environment");
  if (environment.length > 0) return { kind: "environment", detail: environment.map((e) => e.detail).join("; "), gates: environment.flatMap((e) => e.gates) };
  // Criteria nothing can prove decide it next: no attempt by the builder would make them certifiable.
  const unprovable = outcomes.find((o): o is Extract<VerifyOutcome, { kind: "unprovable" }> => o.kind === "unprovable");
  if (unprovable) return unprovable;
  // The change's own failures go to the agent; only when there are none does a red base stop the unit.
  const baseline = outcomes.filter((o): o is Extract<VerifyOutcome, { kind: "baseline" }> => o.kind === "baseline");
  if (baseline.length > 0 && !outcomes.some((o) => o.kind === "failed")) return { kind: "baseline", detail: baseline.map((b) => b.detail).join("; "), gates: baseline.flatMap((b) => b.gates) };
  const failed = outcomes.filter((o): o is Extract<VerifyOutcome, { kind: "failed" }> => o.kind === "failed");
  const fault = failed.map((f) => f.inspectorFault).filter((x): x is string => x !== undefined).join("\n");
  const testFault = failed.map((f) => f.testFault).filter((x): x is string => x !== undefined).join("\n");
  const criteria = failed.flatMap((f) => f.criteria ?? []);
  return failed.length === 0 ? { kind: "passed" } : { kind: "failed", feedback: failed.map((f) => f.feedback).join("\n\n"), gates: failed.flatMap((f) => f.gates), ...(fault !== "" ? { inspectorFault: fault } : {}), ...(testFault !== "" ? { testFault } : {}), ...(criteria.length > 0 ? { criteria } : {}) };
}

/** Runs every step on the attempt, in order; failed when any failed, with all their feedback. Undefined when there is no step. */
export function combineSteps(steps: readonly (Step | undefined)[]): Step | undefined {
  const present = steps.filter((s): s is Step => s !== undefined);
  if (present.length <= 1) return present[0];
  return async (attempt) => {
    const outcomes: VerifyOutcome[] = [];
    for (const step of present) outcomes.push(await step(attempt));
    return combined(outcomes);
  };
}

/**
 * `step` run at most once per attempt and revision: called again on the same
 * attempt with the same commit and tree (an inspector revised its proofs and
 * the change is verified again), it gives its first outcome rather than
 * running the project's checks over code that has not moved (QA 2026-10-16:
 * 25 revisions each re-ran every check). Undefined when there is no step.
 */
export function oncePerRevision(ctx: Pick<UnitVerificationContext, "worktree" | "policy">, step: Step | undefined): Step | undefined {
  if (!step) return step;
  let last: { readonly attempt: number; readonly commit: string; readonly tree: string; readonly outcome: VerifyOutcome } | null = null;
  return async (attempt) => {
    const { commit, tree } = unitSubject(ctx.worktree, ctx.policy.commit);
    if (last && last.attempt === attempt && last.commit === commit && last.tree === tree) return last.outcome;
    const outcome = await step(attempt);
    last = { attempt, commit, tree, outcome };
    return outcome;
  };
}

/**
 * Runs the steps at once: the project's checks with test integrity, and the inspector's holdout proofs, which
 * work in their own checkout with their own setup and services, so an attempt waits for the slower, not their sum. The
 * outcome is what running them in turn gives, feedback in the steps' order. Undefined when there is no step.
 */
export function concurrentSteps(steps: readonly (Step | undefined)[]): Step | undefined {
  const present = steps.filter((s): s is Step => s !== undefined);
  if (present.length <= 1) return present[0];
  return async (attempt) => combined(await Promise.all(present.map((step) => step(attempt))));
}

/**
 * Whether the checks the unit's verify runs have all passed already on this
 * very revision (commit and tree), under this policy and environment, and are
 * still fresh. A signature changes nothing about the code, so a unit resumed
 * on one is certified on that evidence instead of running the same checks,
 * hidden proofs included, a second time. Any FAIL, any missing check, any
 * expired or differently-produced record means it is not: the checks run.
 */
export function checkedAsIs(ctx: UnitVerificationContext, withHoldout: boolean, now: Date = new Date()): boolean {
  const subject = unitSubject(ctx.worktree, ctx.policy.commit);
  const needs = [...commandGateIds(ctx.policy), ...adapterGateIds(ctx.policy), ...packGates(ctx).map((g) => g.gateId), TEST_INTEGRITY_GATE, ...(withHoldout ? [HOLDOUT_GATE_ID] : [])];
  const store = new EvidenceStore({ repoRoot: ctx.consumerRoot, commitCopy: ctx.policy.config.evidence.commit });
  const here = store.listForUnit(ctx.unitId).filter((r) => r.subject.commit === subject.commit && r.subject.tree === subject.tree && needs.includes(r.gate_id));
  if (here.length === 0) return false;
  // The latest pass over this revision: the records of its highest attempt.
  const last = Math.max(...here.map((r) => r.attempt_no ?? 0));
  const pass = here.filter((r) => (r.attempt_no ?? 0) === last);
  const environment = environmentFingerprint(currentEnvironment());
  return needs.every((g) => pass.some((r) => r.gate_id === g))
    && pass.every((r) => r.outcome !== "FAIL" && !isExpired(r, now) && r.producer.policy_digest === ctx.policy.digest && r.producer.environment_id === environment);
}

/**
 * `step`, except that its first run passes on the evidence the revision
 * already has when `checkedAsIs` says so (a unit resumed on a signature).
 * Later runs, after the agent changed anything, are the real checks.
 */
export function reusingCheckedRevision(ctx: UnitVerificationContext, step: ((attempt: number) => Promise<VerifyOutcome>) | undefined, withHoldout: boolean): ((attempt: number) => Promise<VerifyOutcome>) | undefined {
  if (!step) return step;
  let first = true;
  return async (attempt) => {
    if (first) {
      first = false;
      if (checkedAsIs(ctx, withHoldout)) return { kind: "passed" };
    }
    return step(attempt);
  };
}

/** Certifies the unit's current commit under the trusted policy; a certifier failure is returned typed, never thrown. */
export async function certifyUnit(ctx: UnitVerificationContext, verifierIdentity: string): Promise<Certification> {
  try {
    const subject = unitSubject(ctx.worktree, ctx.policy.commit);
    await wholeOnSubject(ctx, subject);
    const port = createCertifierPort(certifierOptions(ctx, verifierIdentity));
    const verdict = await port.certify(ctx.unitId, subject, []);
    return { kind: "decided", verdict };
  } catch (err) {
    const failure_mode = (err as { failure_mode?: string }).failure_mode ?? "certify.error";
    return { kind: "error", failure_mode, detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The files the attempt changed from its base, for the checks that can be narrowed to them; nothing when no
 * required check can be, so every check runs whole. A deleted file has nothing to select tests by and is left out.
 */
function narrowTo(ctx: UnitVerificationContext, base: string): { readonly changedFiles?: readonly string[] } {
  const commands = ctx.policy.config.project.commands;
  const narrowable = [...commandGateIds(ctx.policy), ...preCheckIds(ctx.policy)].some((id) => {
    const name = id.slice(COMMAND_GATE_PREFIX.length);
    return Object.hasOwn(commands, name) && commands[name]!.narrow !== undefined;
  });
  if (!narrowable || !base) return {};
  return { changedFiles: git(ctx.worktree, ["diff", "--name-only", "--diff-filter=d", "-z", base, "HEAD"]).split("\0").filter((f) => f !== "") };
}

/**
 * Runs whole, on `subject`, each required check whose latest run there was narrow: a narrow pass never
 * certifies, so a revision certified outside the merge queue (one resumed on its evidence, or a unit the queue did not
 * take) has its whole suite run once before the certifier reads it.
 */
async function wholeOnSubject(ctx: UnitVerificationContext, subject: EvidenceSubject): Promise<void> {
  const store = new EvidenceStore({ repoRoot: ctx.consumerRoot, commitCopy: ctx.policy.config.evidence.commit });
  const latest = new Map<string, EvidenceRecord>();
  for (const r of store.listForUnit(ctx.unitId).filter((r) => r.subject.commit === subject.commit && r.subject.tree === subject.tree)) latest.set(r.gate_id, r);
  const narrow = commandGateIds(ctx.policy).filter((id) => latest.get(id)?.scope === "narrow");
  if (narrow.length === 0) return;
  const records = await runCommandGates({
    store, policy: ctx.policy, worktree: ctx.worktree, subject, runId: ctx.registry.run.run_id, unitId: ctx.unitId, traceId: ctx.registry.runTraceId,
    attemptNo: latest.get(narrow[0]!)!.attempt_no ?? ctx.attemptsBefore + 1, timeoutMs: ctx.gateTimeoutMs, only: narrow,
    ...(ctx.env !== undefined ? { env: ctx.env } : {}), ...(ctx.exec ? { exec: ctx.exec } : {}), ...(ctx.services ? { services: ctx.services } : {}), ...(ctx.servicesIsolated ? { servicesIsolated: true } : {}), ...(ctx.secrets ? { secrets: ctx.secrets } : {}),
  });
  for (const r of records) ctx.registry.recordUnitEvent(ctx.unitId, "gate.finished", { gate_id: r.gate_id, outcome: r.outcome, evidence_id: r.evidence_id }, VERIFIER_WRITER, r.attempt_no);
}

/** Must-have criteria whose named test failed or is missing from this attempt's results, as agent feedback. */
function criteriaFeedback(criteria: readonly AcceptanceCriterion[], records: readonly EvidenceRecord[]): string {
  const byGate = new Map(records.map((r) => [r.gate_id, r]));
  const lines = criteria.flatMap((c) => {
    const record = byGate.get(c.check);
    if (c.priority !== "must" || !record || record.outcome !== "PASS" || !c.check_ref) return [];
    const judged = criterionOutcome(record, c.check_ref);
    // A narrow run selects the tests covering the change: a test it did not select is judged by the whole run.
    if (judged.outcome !== "FAIL" || (judged.detail === "test_not_found" && record.scope === "narrow")) return [];
    return [judged.detail === "test_not_found"
      ? `- ${c.ac_id}: no test named "${c.check_ref}" ran in ${c.check}. Name the test that proves this criterion exactly "${c.check_ref}".`
      : `- ${c.ac_id}: the test "${c.check_ref}" failed in ${c.check}.`];
  });
  return lines.length === 0 ? "" : ["### Acceptance criteria not yet proven", "", ...lines].join("\n");
}

/** How a failing local check compares with the same check on the base, and the base's run; the change's own when it cannot be compared (a remote runner, no base). */
async function againstBase(ctx: UnitVerificationContext, base: string, record: EvidenceRecord): Promise<{ readonly comparison: Comparison; readonly base?: Baseline }> {
  // A unit filed to fix this gate on the default branch is asked to fix exactly what the base fails (D1).
  if (ctx.fixesBaseline?.includes(record.gate_id)) return { comparison: { kind: "own" } };
  const name = record.gate_id.slice(COMMAND_GATE_PREFIX.length);
  const check = record.gate_id.startsWith(COMMAND_GATE_PREFIX) && Object.hasOwn(ctx.policy.config.project.commands, name) ? ctx.policy.config.project.commands[name] : undefined;
  // A check that runs on another machine is compared only where it runs; this one cannot see there.
  if (!check || ctx.exec || !base) return { comparison: { kind: "own" } };
  const criteria = (ctx.criteria ?? []).filter((c) => c.check === record.gate_id);
  const named = { whole: criteria.some((c) => !c.check_ref), tests: criteria.flatMap((c) => (c.check_ref ? [c.check_ref] : [])) };
  const onBase = await baselineOf(ctx.consumerRoot, base, record.gate_id, check, ctx.gateTimeoutMs, ctx.env ?? process.env);
  return { comparison: compareWithBase(record, onBase, named), base: onBase };
}

function baselineText(gate: string, c: Comparison, base: string): string {
  const failing = c.kind === "preexisting" && c.failing && c.failing.length > 0 ? ` (${c.failing.slice(0, 5).join(", ")}${c.failing.length > 5 ? ", …" : ""})` : "";
  return `${gate} fails the same way on the base ${base.slice(0, 12)}${failing}: fix it on the default branch as its own ticket, or stop requiring it in Settings`;
}

/**
 * What a failing check's record says failed: its failed steps, failed tests
 * and the errors it printed, since the output's tail can show only a later
 * step that passed.
 */
export function whatFailed(summary: Record<string, unknown> | undefined): string {
  const steps = (Array.isArray(summary?.["steps"]) ? (summary["steps"] as StepResult[]) : []).filter((s) => s.outcome === "FAIL" && !s.setup).map((s) => s.name);
  const report = summary?.["tests"] as TestReport | undefined;
  const tests = report?.status === "parsed" ? report.results.filter((t) => t.outcome === "FAIL").map((t) => (t.suite ? `${t.suite} > ${t.name}` : t.name)) : [];
  const diagnostics = (Array.isArray(summary?.["diagnostics"]) ? (summary["diagnostics"] as StepDiagnostic[]) : []).map((d) => `${d.step ? `${d.step}: ` : ""}${d.file}: ${d.code ? `${d.code} ` : ""}${d.message}`);
  const list = (title: string, items: readonly string[]) => (items.length === 0 ? [] : [title, ...items.slice(0, FEEDBACK_FAILURES_SHOWN).map((i) => `- ${i}`), ...(items.length > FEEDBACK_FAILURES_SHOWN ? [`- and ${items.length - FEEDBACK_FAILURES_SHOWN} more in the full output`] : [])]);
  return [...list("Steps that failed:", steps), ...list("Tests that failed:", tests), ...list("Errors it printed:", diagnostics)].join("\n");
}

function gateFeedback(failed: readonly { readonly record: EvidenceRecord; readonly comparison: Comparison }[], fullLog: (r: EvidenceRecord) => string | undefined): string {
  const sections = failed.map(({ record: r, comparison }) => {
    const full = fullLog(r);
    const tail = typeof r.summary?.["output_tail"] === "string" ? (r.summary["output_tail"] as string) : "";
    // Only what the change broke is the agent's; what the base already fails is said, so it is not chased.
    const scope = comparison.kind === "partly"
      ? `\n\nThese tests fail only with your change; fix them: ${comparison.introduced.join(", ")}.\nThese fail on the base branch too and are not yours to fix: ${comparison.preexisting.join(", ")}.`
      : "";
    const what = whatFailed(r.summary);
    return `### ${r.gate_id} failed (\`${r.producer.command}\`)${scope}${what ? `\n\n${what}` : ""}\n\n\`\`\`\n${tail}\n\`\`\`${full ? `\n\nFull output: ${full}` : ""}`;
  });
  return `The previous attempt's changes fail the project's required checks. Fix them in this worktree.\n\n${sections.join("\n\n")}`;
}

function git(cwd: string, args: readonly string[]): string {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  if (run.status !== 0 || run.error) throw Object.assign(new Error(`git ${args.join(" ")} failed: ${(run.stderr || run.error?.message || String(run.status)).trim()}`), { failure_mode: "git_error" });
  return run.stdout.trim();
}

/**
 * The merge queue's evidence port: the unit's latest record per
 * gate on `certifiedCommit`, and a rerun that executes a local command gate
 * against the rebased subject. A gate this machine cannot run (a CI check)
 * returns its old record, which the queue refuses as not bound — fail closed.
 */
export function mergeEvidencePort(ctx: UnitVerificationContext, certifiedCommit: string, ci?: UnitCiContext, holdout?: { readonly inspection: Promise<Inspection>; readonly station: string }): EvidencePort {
  const store = new EvidenceStore({ repoRoot: ctx.consumerRoot, commitCopy: ctx.policy.config.evidence.commit });
  // One holdout run per rebased commit records both holdout gates (ADR-070).
  const holdoutRuns = new Map<string, Promise<readonly EvidenceRecord[]>>();
  const rerunHoldout = async (subject: EvidenceSubject, attemptNo: number): Promise<readonly EvidenceRecord[]> => {
    const pending = holdoutRuns.get(subject.commit) ?? (async () => {
      const written = await holdout!.inspection;
      return (await runHoldoutGate({
        store, policy: ctx.policy, consumerRoot: ctx.consumerRoot, worktree: ctx.worktree, subject, inspection: written, station: holdout!.station, criteriaApproved: criteriaApprovedFor(ctx, written),
        runId: ctx.registry.run.run_id, unitId: ctx.unitId, traceId: ctx.registry.runTraceId, attemptNo, timeoutMs: ctx.gateTimeoutMs,
        ...holdoutRunsWith(ctx),
        ...(ctx.runDir !== undefined ? { ticket: ticketText(ctx.runDir, ctx.unitId) } : {}),
      })).records;
    })();
    holdoutRuns.set(subject.commit, pending);
    return pending;
  };
  // One push and one CI wait per rebased commit, however many CI gates went stale.
  const ciRuns = new Map<string, Promise<CiEvidence>>();
  const rerunOnHost = (subject: EvidenceSubject): Promise<CiEvidence> => {
    const pending = ciRuns.get(subject.commit) ?? pushAndCollect(ctx, ci!, subject);
    ciRuns.set(subject.commit, pending);
    return pending;
  };
  return {
    policyDigest: ctx.policy.digest,
    // A required gate, or one terafactory produces (the inspector's proofs carry the criteria), is seen again; an optional check on the host is not.
    wanted: (record) => ctx.policy.config.certify.required_gates.includes(record.gate_id) || gateProducer(ctx.policy, record.gate_id) !== "host",
    listForUnit: async (unitId) => {
      const latest = new Map<string, EvidenceRecord>();
      for (const r of store.listForUnit(unitId).filter((r) => r.subject.commit === certifiedCommit)) latest.set(r.gate_id, r);
      return [...latest.values()];
    },
    rerun: async (record, subject) => {
      const common = {
        store, policy: ctx.policy, worktree: ctx.worktree, subject, runId: ctx.registry.run.run_id, unitId: ctx.unitId, traceId: ctx.registry.runTraceId,
        attemptNo: record.attempt_no ?? ctx.attemptsBefore + 1, timeoutMs: ctx.gateTimeoutMs, only: [record.gate_id], ...(ctx.env !== undefined ? { env: ctx.env } : {}), ...(ctx.exec ? { exec: ctx.exec } : {}), ...(ctx.services ? { services: ctx.services } : {}), ...(ctx.servicesIsolated ? { servicesIsolated: true } : {}), ...(ctx.secrets ? { secrets: ctx.secrets } : {}),
      };
      // Each gate is rerun on the rebased commit by the producer that made it; one with no producer here keeps its record, which the queue then refuses as unbound.
      switch (gateProducer(ctx.policy, record.gate_id)) {
        case "adapter": return (await runAdapterGates(common))[0] ?? record;
        case "pack": {
          const again = (await runPackGates(common))[0] ?? record;
          // A rebased commit is a change of its own: a kept document's update is drafted for it as for the one certified (ADR-099 D5).
          if (again.summary?.["reason"] !== UPDATE_PENDING || !subject.base) return again;
          await draftPendingDocuments(ctx, { base: subject.base, commit: subject.commit }, [record.gate_id]);
          return (await runPackGates(common))[0] ?? again;
        }
        case "integrity": return (await runIntegrityGate(ctx, store, subject, common.attemptNo)).record;
        case "holdout": return holdout ? (await rerunHoldout(subject, common.attemptNo)).find((r) => r.gate_id === record.gate_id) ?? record : record;
        case "command": return (await runCommandGates(common))[0] ?? record;
        case "extension": return (await extensions.rerunGate(ctx.policy, record.gate_id, common, ctx.extension ?? {}, gateScope(ctx)))[0] ?? record;
        case "host": {
          if (!ci) return record;
          const collected = await rerunOnHost(subject);
          // The rebased commit's CI not finished in time is the host's wait, not a verdict on the change (ADR-095).
          if (collected.kind === "collected" && collected.missing.includes(record.gate_id)) throw Object.assign(new Error(`${record.gate_id} did not finish on the rebased commit ${subject.commit.slice(0, 12)} within factory.ci_wait_minutes: once it has, recover with Repair environment, or raise the wait in Settings`), { failure_mode: "checks_unavailable" });
          return (collected.kind === "collected" ? collected.records.find((r) => r.gate_id === record.gate_id) : undefined) ?? record;
        }
      }
    },
  };
}

/** The merge queue's certifier port: the same certifier, recording certify.decided and taking the certified edge. */
export function mergeCertifierPort(ctx: UnitVerificationContext, verifierIdentity: string): CertifierPort {
  return createCertifierPort(certifierOptions(ctx, verifierIdentity));
}

/** The newest attempt's record: the attempt whose commit is certified. */
function provenanceOf(runDir: string, unitId: string): { completeness: "complete"; record_digest: string } | undefined {
  const latest = latestProvenance(runDir, unitId);
  return latest ? { completeness: "complete", record_digest: latest.digest } : undefined;
}

function certifierOptions(ctx: UnitVerificationContext, verifierIdentity: string): Parameters<typeof createCertifierPort>[0] {
  const criteria = ctx.criteria;
  return {
    repoRoot: ctx.consumerRoot, policyRef: ctx.policy.ref, verifierIdentity, registry: ctx.registry,
    // A project kept on the platform has no remote: its base is trusted here as when the pass read the policy.
    localBaseBranch: ctx.policy.config.project.default_base,
    // While the project's own checks are not applied, a change is held to the inspector's proofs and the integrity check (ADR-112).
    ...(() => { const gates = proofGates(ctx.policy.config, ctx.criteria ?? []); return gates ? { proofGates: gates } : {}; })(),
    ...(criteria ? { criteriaFor: () => criteria } : {}),
    ...(ctx.runDir ? {
      provenanceFor: (unitId: string) => provenanceOf(ctx.runDir!, unitId),
      inspectionFor: (unitId: string) => inspectionInputFor(ctx.runDir!, unitId),
      // A change built on another model than policy asked for is not certified.
      modelCheckFor: (unitId: string) => {
        const latest = latestProvenance(ctx.runDir!, unitId);
        return (latest ? modelMismatch(latest.record) : null) ?? undefined;
      },
    } : {}),
    ...(ctx.onCertificate ? { onCertificate: ctx.onCertificate } : {}),
    ...(ctx.exceptions ? { exceptionsFor: ctx.exceptions } : {}),
    revealedFor: (unitId: string) => [...new Set(ctx.registry.unitEvents(unitId).filter((e) => e.type === "attempt.feedback").flatMap((e) => (e.payload as { revealed?: string[] }).revealed ?? []))],
  };
}

// Lease on the head last published, as the merge queue's own push does, so a concurrent push is never overwritten.
async function pushAndCollect(ctx: UnitVerificationContext, ci: UnitCiContext, subject: EvidenceSubject): Promise<CiEvidence> {
  const published = git(ctx.worktree, ["rev-parse", "--verify", `refs/remotes/origin/${ci.branch}`]);
  const push = await callAdapter({
    category: "git", impl: ci.gitHost, fn: "tera_git_branch_push", args: [ci.branch, `--force-with-lease=${published}`], repoRoot: ctx.worktree, timeoutMs: PUSH_TIMEOUT_MS,
    ...(ci.terafactoryRoot !== undefined ? { terafactoryRoot: ci.terafactoryRoot } : {}), ...(ctx.env !== undefined ? { env: ctx.env } : {}),
  });
  const body = push.parsed as { ok?: boolean; reason?: string; detail?: string } | undefined;
  if (body?.ok !== true) throw Object.assign(new Error(`tera_git_branch_push of the rebased ${ci.branch} failed: ${pushFailure(body)}`), { failure_mode: "git_error" });
  return ci.collect(subject);
}
