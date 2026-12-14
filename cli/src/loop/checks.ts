// PR check-status helpers for run-until-merged (W3-RUNNER-007,
// design.md §3.2 step 6, FR-LOOP-03). Pure functions over the shape
// `tera_git_pr_checks` returns (factory/adapters/git/github.sh: valid
// `gh pr checks --json` fields are name/state/link/startedAt/
// completedAt — 'state' values are pass|fail|pending|skipping|cancelled,
// not 'conclusion', per that adapter's own comment).

import { FAILED_TESTS_MAX, type FailedRun } from "../evidence/ci-ingest.ts";

export type CheckState = "pass" | "fail" | "pending" | "skipping" | "cancelled";

export interface PrCheck {
  readonly name: string;
  readonly state: CheckState;
  readonly link?: string;
  /** The workflow that ran it, when the host says: two jobs of one name in two workflows are two checks. */
  readonly workflow?: string;
}

/**
 * Whether a check the host reports is the gate `gate` names: the job itself, or
 * one of the jobs a reusable workflow it calls runs ("caller / inner", ADR-097).
 */
export function namesGate(name: string, gate: string): boolean {
  return name === gate || name.startsWith(`${gate} / `);
}

/**
 * The checks as they stand: a cancelled run (superseded by a newer one, or
 * stopped by hand) is dropped when the same check has another run, and is
 * left `cancelled` otherwise, which decides nothing about the change (ADR-097).
 */
export function settledChecks(checks: readonly PrCheck[]): readonly PrCheck[] {
  const key = (c: PrCheck): string => `${c.workflow ?? ""}\0${c.name}`;
  const ran = new Set(checks.filter((c) => c.state !== "cancelled").map(key));
  return checks.filter((c) => c.state !== "cancelled" || !ran.has(key(c)));
}

export type ChecksSummary = "passed" | "failed" | "pending";

/**
 * The checks that decide the pull request: the ones the policy requires,
 * when it requires any from CI. A deploy, a labeller or a licence bot on the
 * same pull request that fails or waits is the repository's own business, not
 * the change's: sending it back to the agent would loop on what it cannot fix
 * (the boutique rehearsal's "Deploy Staging / GKE", ADR-095). With none
 * required, every reported check decides, as before.
 */
export function decisiveChecks(checks: readonly PrCheck[], required: readonly string[] = []): readonly PrCheck[] {
  const settled = settledChecks(checks);
  // With none required, a run cancelled and never run again decides nothing: it is not the change's.
  return required.length === 0 ? settled.filter((c) => c.state !== "cancelled") : settled.filter((c) => required.some((g) => namesGate(c.name, g)));
}

/**
 * A PR with no checks and none required has nothing to wait on and counts
 * as passed. A check the policy requires from CI that has not registered yet
 * is pending, not passed: right after a PR opens, GitHub reports no checks
 * until its workflows start.
 */
export function summarizeChecks(checks: readonly PrCheck[], required: readonly string[] = []): ChecksSummary {
  const decisive = decisiveChecks(checks, required);
  if (decisive.some((c) => c.state === "fail")) return "failed";
  // A required check whose only run was cancelled has not answered: it is waited on, never passed (ADR-097).
  if (decisive.some((c) => c.state === "pending" || c.state === "cancelled")) return "pending";
  if (required.some((gate) => !checks.some((c) => namesGate(c.name, gate)))) return "pending";
  return "passed";
}

/**
 * Renders the failing checks as feedback to append to the next attempt's
 * prompt: each by name and link, and, when the host gave them, the tests
 * its report says failed and the end of its log, so the agent
 * reads the failure itself rather than a name.
 */
export function formatFailingChecksFeedback(checks: readonly PrCheck[], details: readonly FailedRun[] = []): string {
  const failing = checks.filter((c) => c.state === "fail");
  const lines = ["The following required checks failed on the previous attempt:", ""];
  for (const check of failing) {
    lines.push(`- ${check.name}${check.link ? ` (${check.link})` : ""}`);
    const d = details.find((x) => x.name === check.name);
    if (!d) continue;
    if (d.failed_tests.length > 0) {
      const shown = d.failed_tests.slice(0, FAILED_TESTS_MAX);
      lines.push(`  Failing tests${d.failed_tests.length > shown.length ? ` (${shown.length} of ${d.failed_tests.length})` : ""}: ${shown.join("; ")}`);
    }
    if (d.log_tail !== "") lines.push("", "  The end of its log:", "", "  ```", ...d.log_tail.split("\n").map((l) => `  ${l}`), "  ```", "");
  }
  lines.push("", "Fix the underlying issue and update the same branch.");
  return lines.join("\n");
}
