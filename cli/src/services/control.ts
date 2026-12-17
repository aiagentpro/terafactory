// The floor's and CLI's only write paths besides intake (FR-FLOOR-04, ADR-042): stop one unit, stop the line, resume the line,
// take the recovery a HALT names, and add work to the account-free
// tracker. Each changes lifecycle state only through the run registry,
// records an operator_action with the person's roles, and refuses with a
// typed reason instead of guessing. The loop sees a stop within
// STOP_POLL_MS and ends the unit's agent (cli/src/loop/run-until-merged.ts).

import { MAX_CRITERIA } from "./criteria-limit.ts";
import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { join } from "node:path";
import { eventsPath, RunRegistry } from "../loop/run-registry.ts";
import { readEventLog } from "../loop/event-log.ts";
import { factoryBuild } from "../runtime/version.ts";
import { recoverUnit, RecoveryRefusedError, type RecoveryContext } from "../loop/recovery.ts";
import { attemptPromptPath, ticketSection } from "../loop/prompt.ts";
import { writeHaltLogEntry } from "../audit/halt-log-writer.ts";
import { redactText } from "../harness/redaction.ts";
import { runtimeDir, newTraceId } from "../runtime/runtime-state.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import { intake, trackerSourceKey } from "./intake.ts";
import { FACTORY_LABEL, insertUnderHeading, LABEL_INTAKE_TRACKERS } from "./backlog.ts";
import { criteriaFromDescription } from "../loop/traceability.ts";
import type { Identity } from "../floor/auth.ts";
import type { Issue } from "../loop/workflow.ts";
import type { BaseAdvance } from "../loop/ci-baseline.ts";
import { namedRecovery } from "../loop/halt-codes.ts";
import { lastEvidenceIds } from "../loop/checks-unrun.ts";
import { EvidenceStore } from "../evidence/store.ts";
import { isHoldoutGate } from "../loop/proof-methods.ts";
import { ticketAsPrompted } from "../loop/ticket-as-prompted.ts";
import { ticketReferences, EVIDENCE_HEADING, repositoryOf } from "../loop/ticket-evidence.ts";
import { terafactoryRoot } from "../adapters/loader.ts";
import { ConfigLoadError, loadConfig } from "../config/config-loader.ts";
import type { RecoveryAction, UnitState } from "../types/generated/vocabulary.ts";

export type ControlFailure =
  | "control.unit_not_found"
  | "control.not_stoppable"
  | "control.not_halted"
  | "control.already_merged"
  | "control.recovery_not_named"
  | "control.nothing_to_do"
  | "control.bad_criterion"
  | "control.new_work_required"
  | "control.add_work_in_tracker"
  | "control.no_drafting_agent"
  | "control.not_baseline_failing"
  | "control.exception_not_offered"
  | "control.same_person"
  | "control.reason_required"
  | "recovery_no_relevant_change"
  | "control.not_signable"
  /** Only a first change held for want of checks, in a project with no git host, is merged by a person (ADR-110). */
  | "control.not_first_change"
  | "control.base_moved";

export class ControlError extends Error {
  constructor(message: string, readonly failure_mode: ControlFailure) {
    super(message);
    this.name = "ControlError";
  }
}

/** What recovery needs to know about the world now, injected so each check is testable and none is guessed. */
export interface ControlDeps {
  /** The policy digest the project's config yields now, re-read on each call (orchestrator.policyDigestOf). */
  readonly currentPolicyDigest: () => Promise<string | null>;
  /** The trusted policy certification reads now (certify/policy-ref.ts): its checks and required gates as well as the factory's; null when it cannot be read. */
  readonly currentCertifyPolicyDigest?: () => Promise<string | null>;
  /** The ticket as the tracker holds it now, or null when it is not in an active state. */
  readonly currentTicket: (sourceKey: string) => Promise<Issue | null>;
  /** Whether the environment passes `terafactory doctor` now. */
  readonly environmentHealthy: () => Promise<boolean>;
  /** For a unit halted baseline_failing: whether the default branch moved past its base, and how `gate` fared there. */
  readonly baseAdvance?: (unitId: string, gate: string | null) => Promise<BaseAdvance>;
}

// Work still in progress. A certified unit is done — signed, and merged when auto-merge is on — so a stop never touches it.
const STOPPABLE: ReadonlySet<UnitState> = new Set(["queued", "planned", "building", "verifying", "releasing"]);

interface Located {
  readonly runId: string;
  readonly runDir: string;
  readonly state: UnitState;
  readonly source: string | null;
  readonly policyDigest: string | null;
  readonly halt: { readonly halt_code: string; readonly gate: string | null; readonly recovery_actions: readonly RecoveryAction[] } | null;
}

function locate(consumerRoot: string, unitId: string): Located {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const u = state.units[unitId];
  if (!u) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  const run = state.runs[u.run_id];
  return {
    runId: u.run_id,
    runDir: join(runtimeDir(consumerRoot), "runs", u.run_id),
    state: u.state,
    source: run?.source ?? null,
    policyDigest: run?.policy_digest ?? null,
    halt: u.halt ?? null,
  };
}

const operatorWriter = (who: Identity): { kind: "operator"; component: string } => ({ kind: "operator", component: who.id });

/** Stops one unit now: halts it with operator_stop (recovery: resume) and records who stopped it and why. */
export function stopUnitNow(consumerRoot: string, unitId: string, who: Identity, reason: string, code: "operator_stop" | "stalled" = "operator_stop"): void {
  const at = locate(consumerRoot, unitId);
  if (!STOPPABLE.has(at.state)) throw new ControlError(`${unitId} is ${at.state}; only a unit that is still in progress can be stopped`, "control.not_stoppable");
  const registry = RunRegistry.resume(at.runDir);
  registry.recordHalt(unitId, { code, recovery: ["resume"] }, operatorWriter(who));
  writeHaltLogEntry(consumerRoot, { failureMode: code, traceId: registry.runTraceId, context: { run_id: at.runId, unit_id: unitId, actor_kind: "operator", actor_id: who.id, reason } });
  recordOperatorAction(consumerRoot, who, { runId: at.runId, unitId, action: "stop_unit", target: unitId, outcome: "stopped" });
}

// Who resumes a unit the platform itself stalled: the factory, on record as such.
const FACTORY: Identity = { id: "factory", roles: [], provider: "local" };

/**
 * Resumes each unit the platform stalled (a pass that ended without finishing
 * it, a worker that lost its lease) as a person's resume would, once per run
 * (ADR-097): the stop was the factory's, so it picks the unit up itself. A
 * second stall in the same run waits for a person. Returns the units resumed.
 */
export function resumeStalledOnce(consumerRoot: string): string[] {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const resumed: string[] = [];
  for (const [unitId, u] of Object.entries(state.units).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (u.state !== "halted" || u.halt?.halt_code !== "stalled") continue;
    const at = locate(consumerRoot, unitId);
    const stalls = readEventLog(eventsPath(at.runDir)).filter((e) => e.unit_id === unitId && e.type === "unit.halted" && (e.payload as { halt_code?: string }).halt_code === "stalled").length;
    if (stalls !== 1) continue;
    recoverUnit(RunRegistry.resume(at.runDir), unitId, "resume", { haltCode: "stalled" });
    recordOperatorAction(consumerRoot, FACTORY, { runId: at.runId, unitId, action: "recover", target: `${unitId}:resume`, outcome: "resumed by the factory: its own pass had stalled" });
    resumed.push(unitId);
  }
  return resumed;
}

/** Stops every unit still in progress. Returns the units stopped; refuses when there are none. */
export function stopLineNow(consumerRoot: string, who: Identity, reason: string): string[] {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const active = Object.entries(state.units).filter(([, u]) => STOPPABLE.has(u.state)).map(([id]) => id).sort();
  if (active.length === 0) throw new ControlError("nothing on the line is in progress", "control.nothing_to_do");
  for (const unitId of active) stopUnitNow(consumerRoot, unitId, who, reason);
  for (const runId of new Set(active.map((id) => state.units[id]!.run_id))) {
    recordOperatorAction(consumerRoot, who, { runId, action: "stop_line", target: "line", outcome: `stopped ${active.length}` });
  }
  return active;
}

/** Records a person's restart of the line on every run with work not yet done; returns those units. */
export function recordLineRestart(consumerRoot: string, who: Identity): string[] {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const open = Object.entries(state.units).filter(([, u]) => u.state !== "released" && u.state !== "superseded" && u.state !== "certified").map(([id]) => id).sort();
  for (const runId of new Set(open.map((id) => state.units[id]!.run_id))) {
    recordOperatorAction(consumerRoot, who, { runId, action: "recover", target: "line", outcome: "restarted after the audit trail verified" });
  }
  return open;
}

/**
 * Resumes every unit halted on a red base whose base has since been fixed
 * (R3): each is resumed as Resume on it would be, precondition and
 * all, so one still on a red base is refused and named, never forced.
 */
export async function resumeFixedBaseNow(consumerRoot: string, who: Identity, deps: ControlDeps, visible: (unitId: string) => boolean = () => true): Promise<{ readonly resumed: readonly string[]; readonly refused: readonly { readonly unit: string; readonly detail: string }[] }> {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const halted = Object.entries(state.units).filter(([id, u]) => u.state === "halted" && u.halt?.halt_code === "baseline_failing" && visible(id)).map(([id]) => id).sort();
  if (halted.length === 0) throw new ControlError("no unit is waiting on a red default branch", "control.nothing_to_do");
  const resumed: string[] = [];
  const refused: { unit: string; detail: string }[] = [];
  for (const unitId of halted) {
    try {
      await recoverNow(consumerRoot, unitId, "resume", who, deps);
      resumed.push(unitId);
    } catch (e) {
      if (!(e instanceof ControlError)) throw e;
      refused.push({ unit: unitId, detail: e.message });
    }
  }
  return { resumed, refused };
}

/** Resumes every unit a person stopped. Returns them; refuses when none is stopped. */
export function resumeLineNow(consumerRoot: string, who: Identity): string[] {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const stopped = Object.entries(state.units).filter(([, u]) => u.state === "halted" && u.halt?.halt_code === "operator_stop").map(([id]) => id).sort();
  if (stopped.length === 0) {
    // Tickets resumed one by one after Stop the line still leave the line stopped: starting it is recorded on its own (testbed, 2026-10-03).
    const latestRun = Object.keys(state.runs).sort().at(-1);
    if (!state.line?.stopped || latestRun === undefined) throw new ControlError("no unit on the line was stopped by a person", "control.nothing_to_do");
    recordOperatorAction(consumerRoot, who, { runId: latestRun, action: "recover", target: "line", outcome: "resumed 0" });
    return [];
  }
  for (const unitId of stopped) {
    const at = locate(consumerRoot, unitId);
    recoverUnit(RunRegistry.resume(at.runDir), unitId, "resume", { haltCode: "operator_stop" });
  }
  for (const runId of new Set(stopped.map((id) => state.units[id]!.run_id))) {
    recordOperatorAction(consumerRoot, who, { runId, action: "recover", target: "line", outcome: `resumed ${stopped.length}` });
  }
  return stopped;
}

/** The ticket section of the unit's first prompt, as the agent saw it. */
/** The latest attempt's prompt: a change is measured against what the agent was last told. */
function lastPrompt(runDir: string, unitId: string): string | null {
  let attempt = 1;
  while (existsSync(attemptPromptPath(runDir, unitId, attempt + 1))) attempt++;
  const path = attemptPromptPath(runDir, unitId, attempt);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * Whether the ticket names a CI run of this repository that the platform can now read and the last prompt did not
 * carry: the platform has something to give the agent, which is a change to what it was told, though the
 * ticket's own text has not changed.
 */
async function namesUnreadEvidence(consumerRoot: string, runDir: string, unitId: string, ticket: Issue): Promise<boolean> {
  const last = lastPrompt(runDir, unitId);
  if (last === null || last.includes(EVIDENCE_HEADING)) return false;
  if (ticketReferences(`${ticket.title}\n${ticket.description ?? ""}`, repositoryOf(consumerRoot)).length === 0) return false;
  try {
    return (await loadConfig(consumerRoot, terafactoryRoot())).project.git_host !== "none";
  } catch (err) {
    // No readable configuration: there is no git host to read a run from.
    if (err instanceof ConfigLoadError) return false;
    throw err;
  }
}

function promptedTicket(runDir: string, unitId: string, identifier: string): string | null {
  const text = lastPrompt(runDir, unitId);
  if (text === null) return null;
  const start = text.indexOf(`## Ticket ${identifier}:`);
  if (start === -1) return null;
  const next = text.indexOf("\n## ", start + 1);
  return text.slice(start, next === -1 ? undefined : next).trim();
}

/** The trusted policy digests the unit's latest evidence was produced under: what its last certification decided by. */
function certifiedUnder(consumerRoot: string, runDir: string, unitId: string): Set<string> {
  const ids = new Set(lastEvidenceIds(readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId)).values());
  return new Set(new EvidenceStore({ repoRoot: consumerRoot }).listForUnit(unitId).filter((r) => ids.has(r.evidence_id)).map((r) => r.producer.policy_digest));
}

const WHY_REFUSED: Readonly<Record<RecoveryAction, string>> = {
  resume: "Nothing that caused the stop has changed. Fix the cause first, then resume.",
  repair_environment: "Nothing has changed since the stop: the factory is the same release and the environment still fails terafactory doctor. Repair it first.",
  correct_input: "The ticket is unchanged since the unit stopped. Edit the ticket first.",
  change_policy: "The policy is unchanged since the unit stopped. Change the factory policy, or the checks and required gates in Settings, first.",
  supersede_revision: "Superseding needs the new revision's commit; use `terafactory recover <unit> supersede_revision --commit <sha>`.",
};

/**
 * Takes one recovery the unit's HALT names (ADR-042), after checking the
 * change it needs has really happened: a new policy digest, an edited
 * ticket, a passing environment check, or a person's stop to undo.
 */
export async function recoverNow(consumerRoot: string, unitId: string, action: RecoveryAction, who: Identity, deps: ControlDeps, newCommit?: string): Promise<string> {
  const at = locate(consumerRoot, unitId);
  // Work already on the default branch is never built again.
  const merged = readEventLog(eventsPath(at.runDir)).filter((e) => e.unit_id === unitId && e.type === "unit.merged").at(-1);
  if (merged) {
    const p = merged.payload as { merged_by?: string | null; pr_number?: number };
    throw new ControlError(`${unitId} is already merged${p.pr_number ? ` (pull request #${p.pr_number}` : " ("}${p.merged_by ? `, by ${p.merged_by}` : ""}); there is nothing to recover`, "control.already_merged");
  }
  if (at.state !== "halted" || !at.halt) throw new ControlError(`${unitId} is ${at.state}, not stopped${STOPPABLE.has(at.state) ? `: it is still in progress, and a recovery applies once it stops, or after you stop it (terafactory stop ${unitId})` : ""}`, "control.not_halted");
  if (!namedRecovery(at.halt.halt_code, at.halt.recovery_actions).includes(action)) {
    throw new ControlError(`${unitId}'s HALT (${at.halt.halt_code}) names ${at.halt.recovery_actions.join(" or ")}, not ${action}`, "control.recovery_not_named");
  }
  const ctx: { -readonly [K in keyof RecoveryContext]: RecoveryContext[K] } = { haltCode: at.halt.halt_code };
  if (action === "change_policy") {
    const now = await deps.currentPolicyDigest();
    ctx.policyDigestChanged = now !== null && at.policyDigest !== null && now !== at.policyDigest;
    // A check or required gate corrected since the stop changes what certification decides by, though not the factory's own policy.
    if (!ctx.policyDigestChanged && deps.currentCertifyPolicyDigest) {
      const under = certifiedUnder(consumerRoot, at.runDir, unitId);
      const trusted = under.size > 0 ? await deps.currentCertifyPolicyDigest() : null;
      ctx.policyDigestChanged = trusted !== null && !under.has(trusted);
    }
  }
  if (action === "correct_input") {
    if (!at.source?.startsWith("tracker:")) throw new ControlError("A corrected spec or brief is new work: add it, and the old unit stays stopped.", "control.new_work_required");
    const identifier = at.source.split(":").slice(2).join(":");
    const ticket = await deps.currentTicket(at.source);
    const before = promptedTicket(at.runDir, unitId, identifier);
    // Compared as the loop prompts it: the ticket plus what the floor added to it (approved criteria, clarifications).
    const kind = at.source.split(":")[1] ?? "";
    ctx.planDigestChanged = ticket !== null && before !== null && redactText(ticketSection(ticketAsPrompted(at.runDir, ticket, kind))).trim() !== before;
    // The ticket as written is the same, but it names a CI run the platform can now read for the agent.
    if (!ctx.planDigestChanged && ticket !== null && await namesUnreadEvidence(consumerRoot, at.runDir, unitId, ticket)) ctx.planDigestChanged = true;
  }
  if (action === "repair_environment") {
    // A release since the stop is a repair as much as a healthy doctor is (ADR-097): the fix may be the factory's own.
    const halted = readEventLog(eventsPath(at.runDir)).filter((e) => e.unit_id === unitId && e.type === "unit.halted").at(-1);
    const madeBy = (halted?.payload as { factory_build?: string } | undefined)?.factory_build;
    // A stop recorded before builds were: the factory process started after it is the release that followed.
    const released = madeBy !== undefined ? madeBy !== factoryBuild() : halted !== undefined && Date.parse(halted.ts) < Date.now() - process.uptime() * 1000;
    // Stuck on the pull request's own CI: its cause may be the git host's, as a job it never started is (ADR-097).
    const onHostCi = at.halt.halt_code === "no_progress" && (readEventLog(eventsPath(at.runDir)).filter((e) => e.unit_id === unitId && e.type === "attempt.feedback").at(-1)?.payload as { reason?: string } | undefined)?.reason === "checks_failed";
    ctx.environmentFingerprintChanged = released || onHostCi || await deps.environmentHealthy().catch(() => false);
  }
  if (action === "supersede_revision" && newCommit) ctx.newSubjectCommit = newCommit;
  let refusal = WHY_REFUSED[action];
  if (action === "resume" && at.halt.halt_code === "baseline_failing") {
    const advance = deps.baseAdvance ? await deps.baseAdvance(unitId, at.halt.gate) : { moved: false as const, detail: "the default branch cannot be read here" };
    ctx.baseAdvanced = advance.moved && advance.gate !== "fail";
    refusal = !advance.moved
      ? `Nothing new on the default branch to resume on: ${advance.detail}. Fix the failing check there, then resume.`
      : `${at.halt.gate ?? "The failing check"} still fails on the default branch's new head (${advance.head.slice(0, 7)}). Fix it there, then resume.`;
  }
  try {
    const result = recoverUnit(RunRegistry.resume(at.runDir), unitId, action, ctx, action === "supersede_revision" ? `${unitId}@${newCommit?.slice(0, 7)}` : undefined);
    recordOperatorAction(consumerRoot, who, { runId: at.runId, unitId, action: "recover", target: `${unitId}:${action}`, outcome: result.effect });
    return result.effect;
  } catch (e) {
    if (e instanceof RecoveryRefusedError) {
      recordOperatorAction(consumerRoot, who, { runId: at.runId, unitId, action: "recover", target: `${unitId}:${action}`, outcome: "refused: no relevant change" });
      throw new ControlError(refusal, "recovery_no_relevant_change");
    }
    throw e;
  }
}

/** One acceptance criterion typed on the floor: given, when, then, and the check (and test) that proves it. */
export interface WorkCriterion {
  readonly given: string;
  readonly when: string;
  readonly then: string;
  readonly check: string;
  readonly test?: string;
}

export { MAX_CRITERIA };
// A criterion line as the approval event carries it (intake-criteria-approved.schema.yaml).
const CRITERION_LINE_MAX = 2000;

/**
 * The ticket's `<key>-ACn` lines, each read back by the loop's own parser and
 * refused unless it reads back exactly as typed, so a comma, a parenthesis or
 * a line break cannot turn one criterion into another.
 */
export function criterionLines(key: string, criteria: readonly WorkCriterion[]): string[] {
  if (criteria.length > MAX_CRITERIA) throw new ControlError(`At most ${MAX_CRITERIA} acceptance criteria per ticket.`, "control.bad_criterion");
  return criteria.map((c, i) => {
    const id = `${key}-AC${i + 1}`;
    const parts = { given: c.given.trim(), when: c.when.trim(), then: c.then.trim(), check: c.check.trim(), test: (c.test ?? "").trim() };
    const empty = (["given", "when", "then", "check"] as const).find((k) => parts[k] === "");
    if (empty) throw new ControlError(`${id} needs a ${empty === "check" ? "check that proves it" : `"${empty}"`}.`, "control.bad_criterion");
    // The inspector's file named by the criterion's id is a holdout check's proof, so it names no test (ADR-070).
    if (isHoldoutGate(parts.check) && parts.test) throw new ControlError(`${id} is proven by the inspector's ${parts.check}, which names no test.`, "control.bad_criterion");
    const line = `  ${id}: given ${parts.given}, when ${parts.when}, then ${parts.then} (check: ${parts.check}${parts.test ? `::${parts.test}` : ""}).`;
    const read = criteriaFromDescription(line)?.[0];
    const ref = isHoldoutGate(parts.check) ? id : parts.test;
    const same = read !== undefined && read.ac_id === id && read.given === parts.given && read.when === parts.when && read.then === parts.then && read.check === parts.check && (read.check_ref ?? "") === ref;
    // Refused here, before the tracker moves, rather than by the event's schema after it has (ADR-097).
    if (line.trim().length > CRITERION_LINE_MAX) throw new ControlError(`${id} is longer than ${CRITERION_LINE_MAX} characters: say it shorter, or put the detail in the ticket.`, "control.bad_criterion");
    if (!same || /[\r\n]/.test(Object.values(parts).join(""))) {
      throw new ControlError(`${id} cannot be written on one line as typed: keep each part on one line, and leave out "(check:" and ", when" / ", then" inside a part.`, "control.bad_criterion");
    }
    return line;
  });
}

/**
 * Adds a card to the account-free tracker (kanban.md) under its first
 * active state, with its description and acceptance criteria,
 * where the loop picks it up, and records the intake so the
 * person's action is on the run from the start. Networked trackers take
 * work by assignment in the tracker itself (ADR-045), so this refuses them
 * with how to do that.
 */
export function addWorkNow(consumerRoot: string, who: Identity, work: { readonly title: string; readonly description?: string; readonly criteria?: readonly WorkCriterion[]; readonly trackerKind: string; readonly kanbanPath: string; readonly activeState: string; readonly keyPrefix: string; readonly assignee?: string; readonly policyDigest?: string }): string {
  if (work.trackerKind !== "kanban") {
    const how = LABEL_INTAKE_TRACKERS.has(work.trackerKind) ? `Add the ${FACTORY_LABEL} label to the issue in ${work.trackerKind}, or send it from the Backlog` : `Assign the issue in ${work.trackerKind}${work.assignee ? ` to ${work.assignee}` : " to the factory's assignee"}`;
    throw new ControlError(`${how}; the line picks it up on its next poll.`, "control.add_work_in_tracker");
  }
  // One line, no brackets: a title can never forge a second card or key.
  const title = work.title.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
  if (title === "") throw new ControlError("Work needs a title.", "control.nothing_to_do");
  const path = join(consumerRoot, work.kanbanPath);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const used = [...text.matchAll(new RegExp(`\\[${work.keyPrefix}-(\\d+)\\]`, "g"))].map((m) => Number(m[1]));
  const key = `${work.keyPrefix}-${Math.max(0, ...used) + 1}`;
  // The description is indented under its card; a line that would start a card or a heading cannot, being indented.
  const description = (work.description ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "").map((l) => `  ${l}`);
  const acceptance = criterionLines(key, work.criteria ?? []);
  const lines = text.split("\n");
  insertUnderHeading(lines, work.activeState, [`- [${key}] ${title}`, ...description, ...acceptance]);
  atomicWriteFileSync(path, lines.join("\n")); // the loop may be reading kanban.md right now
  // The same source key the loop derives for the card (orchestrator.trackerFor kind "kanban"), so its intake matches this one.
  // The person who added it is the requester: a recorded fact, so their own-work grants cover it (W7-AUTH-005).
  const run = intake({ consumerRoot, sourceKey: trackerSourceKey("kanban", key), deliveryId: `floor:${newTraceId()}`, title, relationship: { requester: who.id, assignees: [] }, ...(work.policyDigest ? { policyDigest: work.policyDigest } : {}) });
  recordOperatorAction(consumerRoot, who, { runId: run.runId, action: "intake", target: key, outcome: "added to kanban.md" });
  return key;
}
