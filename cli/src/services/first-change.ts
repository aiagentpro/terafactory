// The first change of a project kept on terafactory (ADR-110): with no checks
// yet, nothing can certify it, and with no git host there is no pull request
// for a person to merge. The Engineering Lead merges it here, on the record,
// never certified: the default branch is moved forward to the change's
// commit, the unit ends superseded after unit.merged (certified: false), its
// ticket goes to done, and the learn step records the outcome. The
// environment proof then reads the checks the change added.

import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { fastForwardBranch } from "../branching/fast-forward.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { eventsPath, RunRegistry } from "../loop/run-registry.ts";
import { mergeFirstChangeUnit } from "../loop/recovery.ts";
import { readEventLog } from "../loop/event-log.ts";
import { recordLearning } from "../memory/record-learning.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { newTraceId, runtimeDir } from "../runtime/runtime-state.ts";
import { moveKanbanCard, type BacklogTracker } from "./backlog.ts";
import { ControlError } from "./control.ts";

// Local git on the project's own checkout.
const GIT_TIMEOUT_MS = 30_000;
// Where a merged card goes when WORKFLOW.md names no terminal state.
const DEFAULT_DONE_STATE = "Done";
const LEARN_WRITER = { kind: "system" as const, component: "learn" };

export interface FirstChangeContext {
  readonly gitHost: string;
  readonly defaultBase: string;
  readonly tracker: BacklogTracker;
}

/** Whether `unitId` is a first change held for a person's merge: its halt says so (ADR-110, ADR-112). */
export function heldAsFirstChange(consumerRoot: string, unitId: string): boolean {
  const unit = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units[unitId];
  return unit?.state === "halted" && unit.halt?.halt_code === "not_certified" && (unit.halt.first_change === true || unit.halt.merge_here === true);
}

const git = (root: string, args: readonly string[]): { ok: boolean; out: string } => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return { ok: r.status === 0 && !r.error, out: (r.stdout ?? "").trim() };
};

/**
 * Merges `unitId`, a first change held for want of checks, into the default
 * branch of a project with no git host. Throws ControlError when it is not
 * such a change, when the project has a git host (its pull request is merged
 * there), or when the default branch moved past the change (resume it to
 * rebase). Returns the merge commit.
 */
export function mergeFirstChange(consumerRoot: string, who: Identity, unitId: string, ctx: FirstChangeContext): { readonly unit: string; readonly commit: string } {
  if (ctx.gitHost !== "none") throw new ControlError(`${unitId}'s pull request is on ${ctx.gitHost}: review and merge it there, and the line records it`, "control.not_first_change");
  if (!heldAsFirstChange(consumerRoot, unitId)) throw new ControlError(`${unitId} is not waiting for a person's merge: only a change held with no pull request to merge it from is merged here`, "control.not_first_change");
  const unit = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units[unitId]!;
  const runDir = join(runtimeDir(consumerRoot), "runs", unit.run_id);
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  // The commit the certifier was shown: the change rebased onto the default branch, else its branch as built.
  const rebased = (events.filter((e) => e.type === "merge.rebased").at(-1)?.payload as { head?: string } | undefined)?.head;
  const commit = rebased ?? git(consumerRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/tera/${unitId}`]).out;
  if (!commit) throw new ControlError(`${unitId}'s change is not in this repository any more; resume it to build it again`, "control.not_first_change");
  const base = git(consumerRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${ctx.defaultBase}`]).out;
  if (!git(consumerRoot, ["merge-base", "--is-ancestor", base, commit]).ok) throw new ControlError(`${ctx.defaultBase} moved since ${unitId} was built: resume it, and it is rebased and checked again before you merge it`, "control.base_moved");
  if (!fastForwardBranch(consumerRoot, ctx.defaultBase, base, commit)) throw new ControlError(`${ctx.defaultBase} moved while merging ${unitId}; try again`, "control.base_moved");
  const by = { kind: "operator" as const, component: who.id };
  const registry = RunRegistry.resume(runDir);
  const verdict = (events.filter((e) => e.type === "certify.decided").at(-1)?.payload as { verdict?: string } | undefined)?.verdict ?? null;
  mergeFirstChangeUnit(registry, unitId, by, { commit, verdict });
  const open = Object.values(projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units).filter((u) => u.run_id === unit.run_id && u.state !== "superseded" && u.state !== "released");
  if (open.length === 0) registry.endRun("superseded", by);
  // The ticket is done: its work is on the default branch.
  if (ctx.tracker.kind === "kanban") moveKanbanCard(join(consumerRoot, ctx.tracker.kanbanPath), unitId, ctx.tracker.terminalStates?.[0] ?? DEFAULT_DONE_STATE);
  learnMerged(consumerRoot, registry, unitId, who);
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: unit.halt?.first_change ? "merge_first_change" : "merge_without_certificate", target: unitId, outcome: `merged into ${ctx.defaultBase} at ${commit.slice(0, 12)}, never certified` });
  return { unit: unitId, commit };
}

/** The learn step on this terminal outcome (FR-LEARN-01): merged by a person, never certified. */
function learnMerged(consumerRoot: string, registry: RunRegistry, unitId: string, who: Identity): void {
  const delta = { workflow: "unit", traceId: newTraceId(), date: new Date().toISOString().slice(0, 10), station: "builder", outcome: "PASS" as const, notes: `${unitId}: merged by ${who.id} on the floor without a certificate, with no pull request to merge it from; never certified.` };
  const result = recordLearning({ consumerRoot, delta });
  const base = { workflow: delta.workflow, terminal_outcome: delta.outcome };
  if (result.kind === "recorded") registry.recordUnitEvent(unitId, "learn.delta_written", { ...base, entry_heading: result.entryHeading }, LEARN_WRITER);
  else registry.recordUnitEvent(unitId, "learn.failed", { ...base, failure_mode: result.failure_mode, detail: result.detail }, LEARN_WRITER);
}
