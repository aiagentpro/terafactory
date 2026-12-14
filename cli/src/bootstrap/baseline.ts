// The baseline a bootstrap proved (BOOT.1, docs/bootstrap-loop.md §8): what
// the project's install, build and tests did on the base commit, bound to the
// base revision and the recipe's digest, so a later reader knows exactly what
// it describes. Kept beside the project's runtime state, with a
// schema_version; a stale or missing baseline is simply not trusted.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import type { BootstrapOutcome, ExecutionKind, ProbeResult, StepClass, StepName } from "./types.ts";

export const BASELINE_SCHEMA_VERSION = 1 as const;
const BASELINE_FILE = "baseline.json";

export interface BaselineStep {
  readonly step: StepName;
  readonly exit_code: number | null;
  readonly class: StepClass;
  readonly duration_ms: number;
}

export interface BaselineWorkspace {
  readonly dir: string;
  readonly stack: string;
  readonly steps: readonly BaselineStep[];
  /** Counted tests, when a report said. */
  readonly tests?: { readonly total: number; readonly failed: number };
}

export interface BootstrapBaseline {
  readonly schema_version: typeof BASELINE_SCHEMA_VERSION;
  readonly outcome: BootstrapOutcome;
  readonly base_revision: string;
  readonly recipe_digest: string;
  /** The digest of the recipe the repository's files seeded when this was proven: a later proof starts from the proven recipe only while the seed is unchanged. */
  readonly seed_digest?: string;
  readonly captured_at: string;
  readonly execution: ExecutionKind;
  readonly workspaces: readonly BaselineWorkspace[];
  /** Whether any test actually ran: false for a project with no tests. */
  readonly tests_ran: boolean;
  /** Tests were cut off at the sample limit: they ran, but not the whole suite, so the failing list below is not the base's full one. */
  readonly tests_partial?: boolean;
  /** Tests that fail on the base, as `<workspace> :: <name>`. */
  readonly failing_tests: readonly string[];
  /** Tests (or test steps) that gave different answers on two runs of the same commit. */
  readonly flaky_tests: readonly string[];
}

const baselinePath = (root: string): string => join(runtimeDir(root), "bootstrap", BASELINE_FILE);

/** The baseline a probe shows; `flaky` is what a second run of the test steps disagreed on. */
export function baselineFrom(input: { readonly outcome: BootstrapOutcome; readonly probe: ProbeResult; readonly base_revision: string; readonly recipe_digest: string; readonly seed_digest?: string; readonly flaky: readonly string[]; readonly now: Date }): BootstrapBaseline {
  const workspaces: BaselineWorkspace[] = input.probe.workspaces.map((w) => {
    const test = w.steps.find((s) => s.step === "test" && s.tests);
    return {
      dir: w.dir,
      stack: w.stack,
      steps: w.steps.map((s) => ({ step: s.step, exit_code: s.exit_code, class: s.class, duration_ms: s.duration_ms })),
      ...(test?.tests ? { tests: { total: test.tests.total, failed: test.tests.failed } } : {}),
    };
  });
  const failing = input.probe.workspaces.flatMap((w) => w.steps.filter((s) => s.step === "test").flatMap((s) => (s.tests?.failing ?? []).map((n) => `${w.dir} :: ${n}`)));
  const testsRan = input.probe.workspaces.some((w) => w.steps.some((s) => s.step === "test" && (s.class === "pass" || s.class === "tests_failed" || s.class === "unfinished")));
  const partial = input.probe.workspaces.some((w) => w.steps.some((s) => s.step === "test" && s.class === "unfinished"));
  return {
    schema_version: BASELINE_SCHEMA_VERSION,
    outcome: input.outcome,
    base_revision: input.base_revision,
    recipe_digest: input.recipe_digest,
    ...(input.seed_digest ? { seed_digest: input.seed_digest } : {}),
    captured_at: input.now.toISOString(),
    execution: input.probe.execution,
    workspaces,
    tests_ran: testsRan,
    ...(partial ? { tests_partial: true } : {}),
    failing_tests: failing,
    flaky_tests: [...input.flaky],
  };
}

export function writeBaseline(root: string, baseline: BootstrapBaseline): void {
  mkdirSync(join(runtimeDir(root), "bootstrap"), { recursive: true });
  atomicWriteFileSync(baselinePath(root), `${JSON.stringify(baseline, null, 2)}\n`);
}

/** The kept baseline, or null when none was written or it is not one this version reads. */
export function readBaseline(root: string): BootstrapBaseline | null {
  const path = baselinePath(root);
  if (!existsSync(path)) return null;
  try {
    const b = JSON.parse(readFileSync(path, "utf8")) as BootstrapBaseline;
    return b.schema_version === BASELINE_SCHEMA_VERSION ? b : null;
  } catch {
    return null;
  }
}

/** Whether `baseline` describes this revision under this recipe: anything else is not to be relied on (fail closed). */
export function baselineHolds(baseline: BootstrapBaseline | null, revision: string, digest: string): baseline is BootstrapBaseline {
  return baseline !== null && baseline.base_revision === revision && baseline.recipe_digest === digest;
}
