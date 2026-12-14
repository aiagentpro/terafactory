// Whose fault a HALT is (FR-ROUTE-01, design.md §11.8). Outcome
// telemetry judges an agent by the units it could have finished: a unit its
// account, the environment, the ticket or a person stopped says nothing
// about the agent, and routing on it would learn from failures no agent
// caused. Every unit HALT in factory/guardrails.md §3 is classed here; a
// test fails until a new one is.

/** The agent's own work fell short. */
export const AGENT_HALTS: ReadonlySet<string> = new Set([
  "attempts_exhausted",
  "not_certified",
  "no_change",
  // An attempt that changed nothing after a failure: the builder's, as its earlier attempts were.
  "no_progress",
  "unit_plan_invalid",
  "budget_exceeded",
  "timeout",
  "forbidden_command",
  "secret_detected",
]);

/** Something outside the agent's work stopped the unit: its account, the machine, the repository's base, the ticket, the tracker or a person. */
export const PLATFORM_HALTS: ReadonlySet<string> = new Set([
  "agent_limit",
  "agent_signin",
  "harness_unavailable",
  "harness_policy_unsupported",
  "runner_policy_unsupported",
  "dispatch_failed",
  "checks_unavailable",
  "environment_unavailable",
  "baseline_failing",
  "merge_conflict_unresolvable",
  "tracker_error",
  "git_error",
  "input_invalid",
  "ticket_not_buildable",
  // The inspection's proofs, not the builder's work: the builder may never have been judged.
  "proofs_not_ready",
  "operator_stop",
  "pr_closed",
  // The host holds a certified change for a person's review or a branch rule (ADR-097): nothing about the agent's work.
  "merge_blocked",
  "recovery_no_relevant_change",
  // The pass that took the unit ended without finishing it (a restart, a lost lease): its cause is never in the unit (guardrails §3).
  "stalled",
]);

/** Platform stops that are about the repository itself: a lesson can still come of them. */
const ABOUT_THE_REPOSITORY: ReadonlySet<string> = new Set(["baseline_failing", "merge_conflict_unresolvable"]);

/**
 * True when a stop with `code` says nothing about the code: the
 * environment's, terafactory's own, the tracker's, an account's or a
 * person's. It is recorded but never promoted into a lesson (ADR-082 D3).
 */
export function teachesNothing(code: string): boolean {
  return PLATFORM_HALTS.has(code) && !ABOUT_THE_REPOSITORY.has(code);
}

/** True when a unit halted with `code` should not count against its agent. */
export function isPlatformHalt(code: string): boolean {
  return PLATFORM_HALTS.has(code);
}

/** Whose fault a HALT is, as the team view counts them. */
export type HaltClass = "agent" | "platform";

export const haltClassOf = (code: string): HaltClass => (isPlatformHalt(code) ? "platform" : "agent");

/**
 * Whether the customer's agent working alone (Claude Code, Codex) would likely have finished a ticket the factory
 * stopped with `code` (ADR-097): `would_finish` the stop is the factory's own doing, a defect to fix; `would_stop_too`
 * the agent alone meets it as well (an account limit, a ticket that cannot be built as written); `unknown` the agent's
 * own work fell short, where an agent alone might have gone on; `not_applicable` a person decided.
 */
export type AgentAlone = "would_finish" | "would_stop_too" | "unknown" | "not_applicable";

const WOULD_FINISH: ReadonlySet<string> = new Set([
  "git_error", "checks_unavailable", "environment_unavailable", "proofs_not_ready", "dispatch_failed", "harness_unavailable",
  "harness_policy_unsupported", "runner_policy_unsupported", "tracker_error", "recovery_no_relevant_change", "stalled",
  // An agent alone resolves a conflict, and opens its pull request over a base that already fails.
  "merge_conflict_unresolvable", "baseline_failing",
  // An agent alone would have opened the pull request without the independent check that held it.
  "not_certified",
]);
const WOULD_STOP_TOO: ReadonlySet<string> = new Set(["agent_limit", "agent_signin", "ticket_not_buildable", "input_invalid", "secret_detected", "forbidden_command"]);
// A person decided, or the host waits for one (an agent alone could not merge past a required review either).
const A_PERSON: ReadonlySet<string> = new Set(["operator_stop", "pr_closed", "merge_blocked"]);

export function agentAloneOf(code: string): AgentAlone {
  if (WOULD_FINISH.has(code)) return "would_finish";
  if (WOULD_STOP_TOO.has(code)) return "would_stop_too";
  if (A_PERSON.has(code)) return "not_applicable";
  return "unknown";
}
