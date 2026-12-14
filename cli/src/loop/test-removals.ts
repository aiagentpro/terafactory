// Test removals the ticket asks for (ADR-072 D3): when a ticket
// retires something, its tests go too, and test.integrity would call that
// weakening. Guessing from source patterns is per-language, so the change
// says why: the builder writes `removed-tests.yaml` naming each test file it
// removes or skips, the criterion that requires it and why. The loop takes
// the file out before committing and keeps it with the run. A removal is
// accepted only when its criterion is this unit's and its words ask to
// remove, retire, replace or stop something; the finding stays on record,
// marked explained, for a reviewer to see.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

import { formatValidationErrors, sharedSchemaValidator } from "../schema/validator.ts";
import type { AcceptanceCriterion } from "../types/generated/unit-plan.ts";
import type { RemovedTests } from "../types/generated/removed-tests.ts";
import type { IntegrityFinding } from "./test-integrity.ts";

export const REMOVED_TESTS_FILE = "removed-tests.yaml";

/** Where a unit's explanation is kept with its run, out of its worktree. */
export function removalsPath(runDir: string, unitId: string): string {
  return join(runDir, "removals", `${unitId.replace(/[^A-Za-z0-9._-]/g, "_")}.yaml`);
}
const SCHEMA = "contracts/removed-tests.schema.yaml";
// A criterion that asks for something to go: the words a ticket uses to retire behaviour.
const ASKS_FOR_REMOVAL = /\b(remove[sd]?|removal|retire[sd]?|retirement|delete[sd]?|drop(?:s|ped)?|replace[sd]?|deprecate[sd]?|withdraw[sn]?|stop(?:s|ped)?|disable[sd]?|unregister(?:s|ed)?|no longer|absent|gone|410)\b/i;

export type Removals =
  | { readonly kind: "none" }
  | { readonly kind: "explained"; readonly removed: RemovedTests["removed"] }
  | { readonly kind: "invalid"; readonly detail: string };

/** Moves `removed-tests.yaml` out of `worktree` to `keepPath`, so it is never committed; a later attempt's file replaces an earlier one's. */
export function takeRemovals(worktreeFile: string, keepPath: string): void {
  if (!existsSync(worktreeFile)) return;
  mkdirSync(dirname(keepPath), { recursive: true });
  rmSync(keepPath, { force: true });
  renameSync(worktreeFile, keepPath);
}

/** The explanation kept at `path`; a file that is not one explains nothing, and says why. */
export async function readRemovals(path: string, terafactoryRoot: string): Promise<Removals> {
  if (!existsSync(path)) return { kind: "none" };
  let doc: unknown;
  try {
    doc = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    return { kind: "invalid", detail: `${REMOVED_TESTS_FILE} is not YAML: ${(err as Error).message}` };
  }
  const valid = await sharedSchemaValidator(terafactoryRoot).validate(SCHEMA, doc);
  if (!valid.ok) return { kind: "invalid", detail: `${REMOVED_TESTS_FILE} is malformed: ${formatValidationErrors(valid.failure, doc).split("\n").slice(1).join("; ").trim()}` };
  return { kind: "explained", removed: (doc as RemovedTests).removed };
}

/** Whether a criterion's words ask for something to be removed, retired, replaced or stopped. */
export function asksForRemoval(c: AcceptanceCriterion): boolean {
  return asksToRemove(`${c.given} ${c.when} ${c.then}`);
}

/** Whether `text` asks for something to go, in the words a ticket uses to retire behaviour. */
export function asksToRemove(text: string): boolean {
  return ASKS_FOR_REMOVAL.test(text);
}

/**
 * Each weakening finding the explanation accounts for becomes `explained`,
 * keeping what it was, the criterion and why; anything else stays as it is.
 * An explanation naming a criterion that is not this unit's, or one that asks
 * for nothing to be removed, accounts for nothing.
 */
export function explainFindings(findings: readonly IntegrityFinding[], removals: Removals, criteria: readonly AcceptanceCriterion[]): IntegrityFinding[] {
  if (removals.kind !== "explained") return [...findings];
  const removing = new Map(criteria.filter(asksForRemoval).map((c) => [c.ac_id, c]));
  return findings.map((f): IntegrityFinding => {
    if (f.kind === "removed_with_code" || f.kind === "explained" || f.kind === "test_cases_rewritten") return f;
    const entry = removals.removed.find((r) => r.file === f.file && removing.has(r.criterion));
    return entry ? { kind: "explained", file: f.file, was: f.kind, criterion: entry.criterion, why: entry.why } : f;
  });
}
