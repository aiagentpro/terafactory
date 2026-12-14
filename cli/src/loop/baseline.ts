// A check that already fails on the unit's base is not the change's fault
// (ADR-066 D8). When a unit's check fails, the same check runs once
// on the base commit in a throwaway worktree (cached per base commit and
// check), and the unit's failure is compared with it: with per-test reports,
// only the tests that fail on the unit and not on the base are the change's;
// without, a check that fails on the base as well cannot be told apart and is
// not sent to the agent. Certification is unchanged: a failing required
// check is never CERTIFIED.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ProjectCheck } from "../config/config-loader.ts";
import { checkDiagnostics, runCheck, type StepDiagnostic, type StepResult } from "../evidence/command-gate.ts";
import { testReportFrom, type TestReport } from "../evidence/test-results.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// A test report larger than this is not one a gate reads (command-gate.ts keeps the same bound).
const MAX_REPORT_BYTES = 1024 * 1024;

export interface Baseline {
  /** The check's result on the base commit; UNKNOWN when it could not be run there. */
  readonly outcome: "PASS" | "FAIL" | "UNKNOWN";
  /** With a per-test report: the tests that fail on the base. */
  readonly failing?: readonly string[];
  /** Every failure the base run shows, keyed as failureKeys keys them; absent in results cached before. */
  readonly failures?: readonly string[];
}

/** What one run of a check shows failing, for comparison with another run of it. */
export interface RunFailures {
  readonly tests?: TestReport | undefined;
  readonly steps?: readonly StepResult[] | undefined;
  readonly diagnostics?: readonly StepDiagnostic[] | undefined;
}

/**
 * The failures a run shows, each keyed as a person reads it (ADR-066 D10):
 * a failing test, a diagnostic (file: message [code], by step), and a
 * failing step (a setup step's failure is the environment's, never here).
 * Undefined when the run says nothing more than that it failed.
 */
export function failureKeys(run: RunFailures): string[] | undefined {
  const tests = failingTests(run.tests) ?? [];
  const diagnostics = (run.diagnostics ?? []).map((d) => `${d.step ? `${d.step}: ` : ""}${d.file}: ${d.message}${d.code ? ` [${d.code}]` : ""}`);
  const steps = (run.steps ?? []).filter((s) => s.outcome === "FAIL" && !s.setup).map((s) => `step ${s.name} failed`);
  if (run.tests?.status !== "parsed" && diagnostics.length === 0 && run.steps === undefined) return undefined;
  return [...tests, ...diagnostics, ...steps];
}

/** A test's key in a comparison: its suite and name, as the report gives them. */
const testKey = (t: { readonly suite?: string; readonly name: string }): string => (t.suite ? `${t.suite} > ${t.name}` : t.name);

/** The failing tests of a parsed report, or undefined when there is none. */
export function failingTests(tests: TestReport | undefined): string[] | undefined {
  return tests?.status === "parsed" ? tests.results.filter((r) => r.outcome === "FAIL").map(testKey) : undefined;
}

const git = (cwd: string, args: readonly string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });

/**
 * The check's result on `base`, run once in a throwaway worktree of the
 * consumer repository and cached under .terafactory/runtime/baselines.
 */
export async function baselineOf(consumerRoot: string, base: string, gateId: string, check: ProjectCheck, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<Baseline> {
  const cacheDir = join(runtimeDir(consumerRoot), "baselines", base);
  const cache = join(cacheDir, `${gateId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  if (existsSync(cache)) return JSON.parse(readFileSync(cache, "utf8")) as Baseline;
  mkdirSync(cacheDir, { recursive: true });
  const dir = mkdtempSync(join(cacheDir, "worktree-"));
  const worktree = join(dir, "w");
  const added = git(consumerRoot, ["worktree", "add", "--detach", worktree, base]);
  if (added.status !== 0) return { outcome: "UNKNOWN" };
  try {
    // As the unit's check ran: its script or its steps, every step even after one failed (ADR-066 D9).
    const run = await runCheck(check, worktree, timeoutMs, env);
    const outcome: Baseline["outcome"] = run.timedOut || run.exitCode === null ? "UNKNOWN" : run.exitCode === 0 ? "PASS" : "FAIL";
    const reportPath = check.report ? join(worktree, check.report.path) : null;
    const text = reportPath && existsSync(reportPath) && statSync(reportPath).size <= MAX_REPORT_BYTES ? readFileSync(reportPath, "utf8") : null;
    const report = check.report && text !== null ? testReportFrom(check.report.format, text) : undefined;
    const failing = failingTests(report);
    const failures = outcome === "FAIL" ? failureKeys({ ...(report ? { tests: report } : {}), ...(run.steps ? { steps: run.steps } : {}), diagnostics: checkDiagnostics(run) }) : undefined;
    const result: Baseline = { outcome, ...(failing ? { failing } : {}), ...(failures ? { failures } : {}) };
    // An outcome that could not be judged is tried again next time; one that was is kept for this base commit.
    if (outcome !== "UNKNOWN") writeFileSync(cache, JSON.stringify(result));
    return result;
  } finally {
    git(consumerRoot, ["worktree", "remove", "--force", worktree]);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** How a unit's failing check compares with its base. */
export type Comparison =
  /** The change broke it: everything goes to the agent. */
  | { readonly kind: "own" }
  /** It fails the same way on the base: nothing is the change's. */
  | { readonly kind: "preexisting"; readonly failing?: readonly string[] }
  /** Some tests fail only with the change: those are the change's; the rest fail on the base too. */
  | { readonly kind: "partly"; readonly introduced: readonly string[]; readonly preexisting: readonly string[] };

/** What the unit's own acceptance criteria name in a check: the whole check, or these tests in it. */
export interface NamedByCriteria {
  readonly whole: boolean;
  readonly tests: readonly string[];
}

/**
 * Compares a unit's failing check record with the same check on the base.
 * What the unit's criteria name is its own job even when the base fails it
 * too (a spec written before its code): a check named without a test is
 * never the base's, and a named test failing is never excused.
 */
export function compareWithBase(record: EvidenceRecord, base: Baseline, named: NamedByCriteria = { whole: false, tests: [] }): Comparison {
  if (base.outcome !== "FAIL" || named.whole) return { kind: "own" };
  const summary = record.summary ?? {};
  const keyed = failureKeys({ tests: summary["tests"] as TestReport | undefined, steps: summary["steps"] as StepResult[] | undefined, diagnostics: summary["diagnostics"] as StepDiagnostic[] | undefined });
  // Every failure keyed on both sides (tests, diagnostics, steps): what fails only with the change is its own (ADR-066 D10).
  const unit = keyed && base.failures ? keyed : failingTests(summary["tests"] as TestReport | undefined);
  const baseFailing = keyed && base.failures ? base.failures : base.failing;
  // Without detail on both sides the two failures cannot be told apart.
  if (!unit || !baseFailing) return { kind: "preexisting" };
  const before = new Set(baseFailing.filter((t) => !named.tests.includes(t)));
  const introduced = unit.filter((t) => !before.has(t));
  const preexisting = unit.filter((t) => before.has(t));
  if (introduced.length === 0) return { kind: "preexisting", failing: preexisting };
  return preexisting.length === 0 ? { kind: "own" } : { kind: "partly", introduced, preexisting };
}
