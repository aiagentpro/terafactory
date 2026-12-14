// Typed vocabularies of the bootstrap loop (BOOT.1, docs/bootstrap-loop.md
// §6, §12). The bootstrap outcome is its own enum: the gate vocabulary
// (PASS | FAIL | INCONCLUSIVE | NOT_RUN) is unchanged and policy still
// decides the effect of non-pass states (FR-VERIFY-03).

// static_proven: a project that cannot run here, proven without running it by what an extension reads (ADR-121 D5).
// empty: a new project with no code yet, never green before its walking skeleton merges (FR-GREEN-03).
export const BOOTSTRAP_OUTCOMES = ["green", "green_with_baseline", "static_proven", "needs_input", "unconverged", "empty"] as const;
export type BootstrapOutcome = (typeof BOOTSTRAP_OUTCOMES)[number];

/** Whether an outcome leaves the project ready for tickets: its baseline is proven. */
export const isReady = (o: BootstrapOutcome): boolean => o === "green" || o === "green_with_baseline";

export const BOOTSTRAP_FAILURE_MODES = [
  "bootstrap.clone_failed",
  "bootstrap.probe_timeout",
  "bootstrap.patch_invalid",
  "bootstrap.patch_refused",
  "bootstrap.no_progress",
  "bootstrap.budget_exhausted",
  "bootstrap.sandbox_unavailable",
  "bootstrap.secret_in_recipe",
  "bootstrap.no_repair_agent",
  "bootstrap.workspace_failed",
  "bootstrap.static_only",
  "bootstrap.empty",
] as const;
export type BootstrapFailureMode = (typeof BOOTSTRAP_FAILURE_MODES)[number];

export class BootstrapError extends Error {
  constructor(message: string, readonly failure_mode: BootstrapFailureMode) {
    super(message);
    this.name = "BootstrapError";
  }
}

export const BOOTSTRAP_EVENTS = [
  "bootstrap.started",
  "bootstrap.discovered",
  "bootstrap.step_started",
  "bootstrap.step_progress",
  "bootstrap.step_finished",
  "bootstrap.probe_result",
  "bootstrap.repair_proposed",
  "bootstrap.repair_applied",
  "bootstrap.repair_refused",
  "bootstrap.converged",
  "bootstrap.unconverged",
  "bootstrap.finding_raised",
  "bootstrap.host_execution",
  "bootstrap.finished",
] as const;
/** The core's events, and those a registered extension adds under its own names (ADR-121 D5). */
export type BootstrapEvent = (typeof BOOTSTRAP_EVENTS)[number] | `bootstrap.${string}`;

/** Why a probe ran: proving the recipe, re-running the tests to find flaky ones, or proving a holdout runner's canary. */
export type ProbePurpose = "probe" | "flaky_check" | "canary" | "build_check";

/** Where a probe ran its commands. `host` is this machine, as a project's own checks run here; never the hosted platform. */
export type ExecutionKind = "container" | "host";

export type StepName = "install" | "build" | "test" | "holdout_canary";

/**
 * How one step ended, from the project's own exit code and report:
 * - `pass`: exited 0 (for a test step: and tests ran).
 * - `tests_failed`: tests ran and some failed. The base is red, the environment works.
 * - `no_tests`: the test command ran and found no tests.
 * - `environment`: it could not do its job (a missing program, package or service, an install error).
 * - `timeout`: cut off at the limit; nothing is known.
 * - `unfinished`: a test run cut off at the bootstrap's sample limit while tests were running and the machine
 *   showed nothing wrong: the environment works, the whole suite was not run (the CI's run is the full one).
 * - `skipped`: an earlier step it depends on did not pass.
 */
export type StepClass = "pass" | "tests_failed" | "no_tests" | "environment" | "timeout" | "unfinished" | "skipped";

export interface TestCounts {
  readonly total: number;
  readonly failed: number;
  /** The failing tests' names, as the report gives them; bounded. */
  readonly failing: readonly string[];
}

/** How much of a test run had finished, as the runner printed it. */
export interface TestProgress {
  readonly done: number;
  readonly unit: "files" | "packages" | "percent";
}

export interface StepProbe {
  readonly step: StepName;
  readonly workspace: string;
  readonly run: string;
  readonly exit_code: number | null;
  readonly class: StepClass;
  readonly duration_ms: number;
  /** Redacted tail of the step's output. */
  readonly output_tail: string;
  /** A short normalized line naming why it failed; equal signatures across iterations mean no progress. */
  readonly signature: string | null;
  readonly tests?: TestCounts;
  /** How far a test run had got when it was cut off at the sample limit. */
  readonly progress?: TestProgress;
  /** What the step's whole output (and its failing tests' full messages) says is not installed; read before anything is cut for display. */
  readonly missing?: { readonly programs: readonly string[]; readonly python: readonly string[] };
  /** Set on a holdout canary run through a runner the detectors implied: the runner's name. */
  readonly runner?: string;
}

export interface WorkspaceProbe {
  readonly dir: string;
  readonly stack: string;
  readonly steps: readonly StepProbe[];
}

export interface ProbeResult {
  readonly workspaces: readonly WorkspaceProbe[];
  readonly services_started: readonly string[];
  readonly services_failed: readonly { readonly name: string; readonly detail: string }[];
  readonly duration_ms: number;
  readonly execution: ExecutionKind;
  /** Hosts the sandbox's egress proxy refused while it ran: what the project's commands reached for and the allowlist denied. */
  readonly egress_refused?: readonly string[];
}

export interface Verdict {
  readonly outcome: BootstrapOutcome;
  /** One line per reason, for people and for the repair agent. */
  readonly reasons: readonly string[];
  /** What only a person can supply: a variable, a credential, a license. */
  readonly blockers: readonly { readonly name: string; readonly why: string }[];
  /** Steps that did not pass and are not a red base. */
  readonly broken: readonly StepProbe[];
}
