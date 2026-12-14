// AC-to-check mapping and the traceability audit (W4-PLAN-003,
// FR-PLAN-02, design.md §18 v2). Every acceptance criterion maps to an
// executable check (`test.<suite>`, `pack.<pack>.<oracle>`) or explicit
// NOT_ASSESSED; the audit is a typed gate — PASS only when 100% of
// must-priority criteria are covered. Policy decides the effect of a
// non-PASS outcome at certification (FR-VERIFY-03), never this module.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { redactDeep, redactText } from "../harness/redaction.ts";
import { UNIT_PLAN_BLOCK_FENCE } from "./unit-block.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import type { TraceabilityReport } from "../types/generated/traceability-report.ts";
import type { Issue } from "./workflow.ts";
import { readEventLog } from "./event-log.ts";
import { eventsPath } from "./run-registry.ts";
import type { PayloadIntakeCriteriaApproved } from "../types/generated/events/intake-criteria-approved.ts";
import { isHoldoutGate } from "./proof-methods.ts";

const NOT_ASSESSED = "NOT_ASSESSED";
const UNIT_BLOCK = new RegExp("```" + UNIT_PLAN_BLOCK_FENCE + "\\n([\\s\\S]*?)\\n```");

type Entry = TraceabilityReport["entries"][number];

// Any proof method covers a criterion (ADR-070): a holdout test or rule, a named test, or a required check by its outcome.
function isCovered(ac: AcceptanceCriterion): boolean {
  return ac.check !== NOT_ASSESSED && ac.check.trim() !== "";
}

/**
 * Audits a unit's acceptance criteria. `null` means the unit's criteria are
 * not machine-mapped (a hand-written ticket with no unit block): the audit
 * cannot tell, so it is INCONCLUSIVE rather than guessed. No criteria at all
 * is FAIL; no must-priority criterion is a vacuous PASS (coverage 1).
 */
export function auditTraceability(unitId: string, criteria: readonly AcceptanceCriterion[] | null): TraceabilityReport {
  if (criteria === null) {
    return { schema_version: 1, unit_id: unitId, outcome: "INCONCLUSIVE", reason: "criteria_not_mapped", must_total: 0, must_covered: 0, coverage: 0, entries: [], uncovered_must: [] };
  }
  const entries: Entry[] = criteria.map((ac) => ({
    ac_id: ac.ac_id,
    priority: ac.priority,
    check: ac.check,
    ...(ac.check_ref !== undefined ? { check_ref: ac.check_ref } : {}),
    status: isCovered(ac) ? "covered" : "not_assessed",
    ...(ac.drafted_by ? { drafted_by: ac.drafted_by } : {}),
    ...(ac.not_assessed_reason ? { reason: ac.not_assessed_reason } : {}),
  }));
  const must = entries.filter((e) => e.priority === "must");
  const uncovered = must.filter((e) => e.status !== "covered").map((e) => e.ac_id);
  const mustCovered = must.length - uncovered.length;
  const base = { schema_version: 1 as const, unit_id: unitId, must_total: must.length, must_covered: mustCovered, coverage: must.length === 0 ? 1 : mustCovered / must.length, entries, uncovered_must: uncovered };

  if (entries.length === 0) return { ...base, outcome: "FAIL", reason: "no_acceptance_criteria", coverage: 0 };
  if (uncovered.length > 0) return { ...base, outcome: "FAIL", reason: "must_not_assessed" };
  return { ...base, outcome: "PASS", reason: "all_must_covered" };
}

/** The acceptance criteria in a ticket's unit block (written by the decomposition station), or null when it has none. */
export function criteriaFromTicket(issue: Issue): AcceptanceCriterion[] | null {
  const match = issue.description?.match(UNIT_BLOCK);
  if (!match) return null;
  let block: unknown;
  try {
    block = JSON.parse(match[1]!);
  } catch {
    // A malformed block is the same as none: the criteria are not machine-mapped.
    return null;
  }
  const criteria = (block as { acceptance_criteria?: unknown }).acceptance_criteria;
  // A holdout criterion's proof is the inspector's file named by its id (ADR-070), as for an AC line.
  return Array.isArray(criteria) ? (criteria as AcceptanceCriterion[]).map((c) => (isHoldoutGate(c.check) && !c.check_ref ? { ...c, check_ref: c.ac_id } : c)) : null;
}

// A criterion written in a ticket as one line, the form the decomposition station writes too:
//   AC-1: given <context>, when <action>, then <outcome> (check: <gate>::<test name>).
// Read as people and agents write it (ADR-095): a list marker before it, a space before the colon, no commas before
// "when" and "then", and no "given" clause at all are all the same criterion. A GitHub issue is a number, so an id
// may start with a digit ("1-AC1"). The check clause runs to the line's last ")", so a test named with parentheses
// ("conflict log (FR-6) > keeps 10") reads whole.
const AC_LINE = /^\s*(?:[-*\u2022]|\d+[.)])?\s*([A-Za-z0-9][\w.-]*)\s*:\s*((?:given\s.+?)?\bwhen\s.+?\bthen\s.+?)\s*\(check:\s*(.+?)\s*\)\.?\s*$/i;
// The context a criterion stated without a "given" clause is read in.
const NO_CONTEXT = "the current system";

/** Splits "given A, when B, then C": the first "when" after the context and the first "then" after it, so a comma or a later "then" stays in its part. */
function clauseParts(clause: string): { given: string; when: string; then: string } | null {
  const whenAt = /(?:,\s*|\s+|^)when\s+/i.exec(clause);
  if (!whenAt) return null;
  const afterWhen = clause.slice(whenAt.index + whenAt[0].length);
  const thenAt = /(?:,\s*|\s+)then\s+/i.exec(afterWhen);
  if (!thenAt) return null;
  const given = clause.slice(0, whenAt.index).replace(/^given\s+/i, "").trim();
  return { given: given === "" ? NO_CONTEXT : given, when: afterWhen.slice(0, thenAt.index).trim(), then: afterWhen.slice(thenAt.index + thenAt[0].length).trim() };
}

/**
 * Criteria written as AC lines in a ticket's description, each a must-have.
 * `check: <gate>::<test name>` names the gate and the test that proves it; a
 * bare `check: <gate>` is proven by the gate's outcome, and a holdout gate's
 * reference is the criterion's own id (ADR-070). Null when the description
 * has no AC line.
 */
export function criteriaFromDescription(description: string | null): AcceptanceCriterion[] | null {
  const criteria = (description ?? "").split("\n").flatMap((line): AcceptanceCriterion[] => {
    const m = AC_LINE.exec(line);
    if (!m) return [];
    const [, acId, clause, check] = m as unknown as [string, string, string, string];
    const parts = clauseParts(clause);
    if (!parts) return [];
    const gate = check.includes("::") ? check.slice(0, check.indexOf("::")).trim() : check.trim();
    const named = check.includes("::") ? check.slice(check.indexOf("::") + 2).trim() : "";
    const ref = named === "" && isHoldoutGate(gate) ? acId : named;
    return [{ ac_id: acId, ...parts, priority: "must", check: gate, ...(ref ? { check_ref: ref } : {}) }];
  });
  return criteria.length > 0 ? criteria : null;
}

const FILES_LINE = /^\s*Files:\s*(.+)$/m;

/** The files a ticket is predicted to touch: its unit block's predicted_files, else a `Files: a, b` line (what the decomposition station writes). */
export function predictedFilesOf(issue: Issue): string[] {
  const block = issue.description?.match(UNIT_BLOCK);
  if (block) {
    try {
      const files = (JSON.parse(block[1]!) as { predicted_files?: unknown }).predicted_files;
      if (Array.isArray(files)) return files.filter((f): f is string => typeof f === "string");
    } catch {
      // A malformed block names no files; the Files line below may still.
    }
  }
  return FILES_LINE.exec(issue.description ?? "")?.[1]!.split(",").map((f) => f.trim()).filter(Boolean) ?? [];
}

/** A ticket's criteria: its unit block when the decomposition station wrote one, else its AC lines, else null. */
export function criteriaForTicket(issue: Issue): AcceptanceCriterion[] | null {
  return criteriaFromTicket(issue) ?? criteriaFromDescription(issue.description);
}

/**
 * The criteria a unit is held to: those approved on the floor when it was
 * taken in, else the ticket's own. An approval is the later, deliberate
 * decision about what done means, checked against what this project can
 * prove, so it replaces criteria the ticket carries (AW-99: a split's block
 * named a check the project runs only in CI).
 */
export function unitCriteriaFor(runDir: string, issue: Issue): AcceptanceCriterion[] | null {
  const approved = approvedCriteriaLines(runDir);
  return (approved ? criteriaFromDescription(approved.join("\n")) : null) ?? criteriaForTicket(issue);
}

/** The criteria a person approved for this run's ticket before it entered the factory, as the AC lines the loop reads; null when none. */
export function approvedCriteriaLines(runDir: string): string[] | null {
  const path = eventsPath(runDir);
  if (!existsSync(path)) return null;
  const approved = readEventLog(path).filter((e) => e.type === "intake.criteria_approved").at(-1);
  return approved ? (approved.payload as unknown as PayloadIntakeCriteriaApproved).criteria.map((c) => c.line) : null;
}

/** `<runDir>/traceability/<unit_id>.yaml` — persisted before the gate result is used. */
export function writeTraceabilityReport(runDir: string, report: TraceabilityReport): string {
  const dir = join(runDir, "traceability");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${report.unit_id}.yaml`);
  atomicWriteFileSync(path, stringifyYaml(redactDeep(report)));
  return path;
}

/** `<runDir>/ticket/<unit_id>.md` — the ticket text the unit was built from, redacted, for the floor's Spec tab. */
/** The ticket text writeTicketText kept for `unitId`, or "" when there is none. */
export function ticketText(runDir: string, unitId: string): string {
  const path = join(runDir, "ticket", `${unitId}.md`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function writeTicketText(runDir: string, unitId: string, issue: Issue): void {
  const dir = join(runDir, "ticket");
  mkdirSync(dir, { recursive: true });
  atomicWriteFileSync(join(dir, `${unitId}.md`), redactText(`${issue.title}\n\n${issue.description ?? ""}`.trim() + "\n"));
}
