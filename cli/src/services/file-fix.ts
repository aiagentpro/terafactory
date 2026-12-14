// File a fix (ADR-067 D1): a unit halted baseline_failing, because a
// required check already fails on the default branch, offers File a fix.
// The fix is filed where work lives (a kanban.md card, or an issue created in
// Jira, Linear or GitHub) with one criterion, "the check passes on the
// default branch", taken into the factory at once, and the halted ticket is
// linked as depending on it. One fix per check and branch while it is open:
// a second unit halted on the same check is linked to it instead. The fix's
// own run treats that check failing on its base as its own to fix.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { haltLogDir } from "../audit/chain-verifier.ts";
import { recordOperatorAction } from "../floor/audit.ts";
import type { Identity } from "../floor/auth.ts";
import { RunRegistry } from "../loop/run-registry.ts";
import { sanitizeWorkspaceKey } from "../loop/workspace.ts";
import type { Issue } from "../loop/workflow.ts";
import { projectFactoryState } from "../readmodel/project.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { redactText } from "../harness/redaction.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { PayloadIntakeFixFiled } from "../types/generated/events/intake-fix-filed.ts";
import { appendToKanbanCard, createAndTake, type BacklogTracker } from "./backlog.ts";
import { addWorkNow, ControlError, type WorkCriterion } from "./control.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// One tracker call; the backlog's bound.
const TRACKER_TIMEOUT_MS = 20_000;
// A fix no longer open: certified (and so merged or waiting to be), released, or ended.
const FIX_CLOSED: ReadonlySet<string> = new Set(["certified", "released", "superseded"]);

/** The unit's branch, named as the loop names it (orchestrator.unitBranch); built here so the loop can call this module. */
const branchOf = (unitId: string): string => `tera/${sanitizeWorkspaceKey(unitId)}`;

export interface FileFixContext {
  readonly tracker: BacklogTracker & { readonly keyPrefix: string };
  readonly defaultBranch: string;
  readonly gitHost: string;
  readonly policyDigest?: string;
  /** The check's command from the trusted policy, for the fix's description; null when it is a CI job. */
  readonly checkCommand?: (gate: string) => string | null;
}

export interface FiledFix {
  readonly fix: string;
  readonly created: boolean;
}

function git(cwd: string, args: readonly string[]): string | null {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** The detail of the unit's last baseline_failing halt, from the halt log. */
function haltDetail(consumerRoot: string, unitId: string): string | null {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort()
    .map((f) => parseYaml(readFileSync(join(dir, f), "utf8")) as { failure_mode?: string; context?: { unit_id?: string; detail?: string } })
    .filter((e) => e.failure_mode === "baseline_failing" && e.context?.unit_id === unitId);
  return entries.at(-1)?.context?.detail ?? null;
}

/**
 * Files, or links, the fix for the check that halted `unitId`
 * baseline_failing. Throws ControlError when the unit is not so halted,
 * and BacklogError when the tracker refuses the fix.
 */
export async function fileFixNow(consumerRoot: string, who: Identity, unitId: string, ctx: FileFixContext): Promise<FiledFix> {
  const state = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() });
  const unit = state.units[unitId];
  if (!unit) throw new ControlError(`no unit ${unitId} on this floor`, "control.unit_not_found");
  const gate = unit.halt?.gate ?? null;
  if (unit.state !== "halted" || unit.halt?.halt_code !== "baseline_failing" || gate === null) {
    throw new ControlError(`${unitId} is not stopped on a check the default branch fails; File a fix is for a unit halted baseline_failing`, "control.not_baseline_failing");
  }
  const baseRef = ctx.gitHost !== "none" ? `origin/${ctx.defaultBranch}` : ctx.defaultBranch;
  const base = git(consumerRoot, ["merge-base", branchOf(unitId), baseRef]) ?? git(consumerRoot, ["merge-base", `origin/${branchOf(unitId)}`, baseRef]);
  if (!base) throw new ControlError(`cannot find where ${unitId} branched from ${baseRef}`, "control.not_baseline_failing");

  const filed = await fileOrFind(consumerRoot, who, gate, base, ctx, unitId, haltDetail(consumerRoot, unitId));
  const fix = filed.fix;
  const open = filed.created ? undefined : filed;
  const linked = await linkToFix(consumerRoot, unitId, fix, ctx.tracker);
  const runDir = join(runtimeDir(consumerRoot), "runs", unit.run_id);
  RunRegistry.resume(runDir).recordRunEvent("intake.fix_filed", { fix, gate, default_branch: ctx.defaultBranch, base, for_unit: unitId, filed_by: who.id, created: open === undefined }, { kind: "operator", component: who.id });
  recordOperatorAction(consumerRoot, who, { runId: unit.run_id, unitId, action: "file_fix", target: fix, outcome: `${open ? "linked to the open fix" : "filed the fix"} for ${gate} on ${ctx.defaultBranch}; ${linked}` });
  return { fix, created: open === undefined };
}

/** The open fix for `gate`, or a new one filed where work lives: one criterion, the check passing on the default branch. */
async function fileOrFind(consumerRoot: string, who: Identity, gate: string, base: string, ctx: FileFixContext, forUnit: string | null, why: string | null): Promise<FiledFix> {
  const openFix = openFixes(consumerRoot, ctx.defaultBranch).get(gate);
  if (openFix !== undefined) return { fix: openFix, created: false };
  const command = ctx.checkCommand?.(gate) ?? null;
  const description = [
    `${gate} already fails on ${ctx.defaultBranch} at ${base.slice(0, 7)}, before any change${why ? `: ${redactText(why)}` : "."}`,
    ...(command ? [`The check runs: ${redactText(command)}`] : []),
    forUnit ? `Filed from the terafactory floor for ${forUnit}, which waits on this fix.` : "Filed from the terafactory floor before any ticket ran: tickets that need this check wait on it.",
  ].join("\n\n");
  const criteria: WorkCriterion[] = [{ given: `${ctx.defaultBranch} with this fix`, when: `${gate} runs`, then: "it passes", check: gate }];
  const title = `Fix ${gate} on ${ctx.defaultBranch}`;
  const fix = ctx.tracker.kind === "kanban"
    ? addWorkNow(consumerRoot, who, { title, description, criteria, trackerKind: "kanban", kanbanPath: ctx.tracker.kanbanPath, activeState: ctx.tracker.activeState, keyPrefix: ctx.tracker.keyPrefix, ...(ctx.policyDigest ? { policyDigest: ctx.policyDigest } : {}) })
    : await createAndTake(consumerRoot, who, { title, description, criteria, type: "bug" }, ctx.tracker, ctx.policyDigest);
  return { fix, created: true };
}

/**
 * Files the fix for a required check the default branch already fails,
 * before any ticket has run into it (R1): offered where setup names
 * the red check. Recorded on the fix's own run with no unit waiting yet;
 * tickets that need the check wait on it from the next pass (R2).
 */
export async function fileBaseFixNow(consumerRoot: string, who: Identity, gate: string, ctx: FileFixContext): Promise<FiledFix> {
  const baseRef = ctx.gitHost !== "none" ? `origin/${ctx.defaultBranch}` : ctx.defaultBranch;
  const base = git(consumerRoot, ["rev-parse", baseRef]);
  if (!base) throw new ControlError(`cannot read ${baseRef} in this repository`, "control.not_baseline_failing");
  const filed = await fileOrFind(consumerRoot, who, gate, base, ctx, null, null);
  if (!filed.created) return filed;
  const runId = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units[filed.fix]?.run_id;
  if (!runId) throw new ControlError(`${filed.fix} was filed but is not on the floor`, "control.unit_not_found");
  RunRegistry.resume(join(runtimeDir(consumerRoot), "runs", runId)).recordRunEvent("intake.fix_filed", { fix: filed.fix, gate, default_branch: ctx.defaultBranch, base, filed_by: who.id, created: true }, { kind: "operator", component: who.id });
  recordOperatorAction(consumerRoot, who, { runId, unitId: filed.fix, action: "file_fix", target: filed.fix, outcome: `filed the fix for ${gate} on ${ctx.defaultBranch} before any ticket ran into it` });
  return filed;
}

/** The open fix for each gate on `defaultBranch`: filed from the floor, and not yet certified, released or ended. */
export function openFixes(consumerRoot: string, defaultBranch: string): Map<string, string> {
  const units = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units;
  const open = new Map<string, string>();
  for (const e of loadFactoryEvents(consumerRoot)) {
    if (e.type !== "intake.fix_filed") continue;
    const f = e.payload as unknown as PayloadIntakeFixFiled;
    if (f.default_branch === defaultBranch && !FIX_CLOSED.has(units[f.fix]?.state ?? "")) open.set(f.gate, f.fix);
  }
  return open;
}

/**
 * Tickets not started yet whose required gates include one with an open fix
 * wait on that fix instead of spending an attempt and halting on a red base
 * (R2): each is linked as depending on the fix where work lives, as
 * a person would link it. Returns the tickets now waiting and on what; a
 * link the tracker refuses is reported, and the ticket still waits.
 */
export async function linkWaitingOnFixes(consumerRoot: string, issues: readonly Issue[], requiredGates: readonly string[], defaultBranch: string, tracker: BacklogTracker): Promise<{ readonly waiting: ReadonlyMap<string, readonly string[]>; readonly refused: readonly string[] }> {
  const open = openFixes(consumerRoot, defaultBranch);
  const fixes = [...new Set(requiredGates.flatMap((g) => (open.has(g) ? [open.get(g)!] : [])))];
  const waiting = new Map<string, readonly string[]>();
  const refused: string[] = [];
  if (fixes.length === 0) return { waiting, refused };
  const units = projectFactoryState(loadFactoryEvents(consumerRoot), { now: new Date() }).units;
  for (const issue of issues) {
    if (fixes.includes(issue.identifier)) continue;
    const state = units[issue.identifier]?.state;
    if (state !== undefined && state !== "queued") continue;
    const linked = new Set(issue.blocked_by.map((b) => b.identifier ?? b.id));
    for (const fix of fixes.filter((f) => !linked.has(f))) {
      const how = await linkToFix(consumerRoot, issue.identifier, fix, tracker);
      if (how.startsWith("not linked")) refused.push(`${issue.identifier}: ${how}`);
    }
    waiting.set(issue.identifier, fixes);
  }
  return { waiting, refused };
}

/** Marks the halted ticket as waiting on the fix where work lives; says how that went, since the fix is filed either way. */
async function linkToFix(consumerRoot: string, unitId: string, fix: string, tracker: BacklogTracker): Promise<string> {
  if (tracker.kind === "kanban") {
    appendToKanbanCard(join(consumerRoot, tracker.kanbanPath), unitId, [`  Blocked by: ${fix}`]);
    return `${unitId} waits on it in ${tracker.kanbanPath}`;
  }
  try {
    const r = await callAdapter({
      category: "tracker", impl: tracker.kind, fn: "tera_tracker_link_issues", args: [unitId, fix, "depends_on"], repoRoot: consumerRoot, timeoutMs: TRACKER_TIMEOUT_MS,
      ...(tracker.env ? { env: tracker.env } : {}), ...(tracker.terafactoryRoot ? { terafactoryRoot: tracker.terafactoryRoot } : {}),
    });
    const body = r.parsed as { ok?: boolean; reason?: string } | undefined;
    return body?.ok === true ? `${unitId} is blocked by it in ${tracker.kind}` : `not linked in ${tracker.kind}: ${redactText(body?.reason ?? "no answer")}`;
  } catch (err) {
    if (err instanceof AdapterError) return `not linked in ${tracker.kind}: ${redactText(err.message)}`;
    throw err;
  }
}
