// The learn step as every terminal path calls it (W12-MEM-001, FR-LEARN-01,
// design.md §19.3, guardrails.md §8). Redacts and validates the delta,
// then runs the learn phase; never throws — the result is either the
// written entry or a typed failure the caller records, so no terminal
// outcome can pass without learning or a record of why it could not.

import { redactText } from "../harness/redaction.ts";
import { runLearnPhase, type LearnOptions, type LearnResult, type Outcome, type RunDelta } from "./learn.ts";

const OUTCOMES: readonly Outcome[] = ["PASS", "FAIL", "HALT", "NOT_RUN"];
const WORKFLOW_NAME = /^[a-z][a-z0-9-]*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type LearnFailureMode = "learn.invalid_delta" | "learn.write_failed" | "learn.lesson_rejected";

export type LearningResult =
  | { readonly kind: "recorded"; readonly entryHeading: string; readonly learn: LearnResult }
  | { readonly kind: "failed"; readonly failure_mode: LearnFailureMode; readonly detail: string };

/** Every free-text field of the delta with known secret values and secret shapes removed. */
export function redactDelta(delta: RunDelta): RunDelta {
  const r = (text: string) => redactText(text);
  return {
    ...delta,
    ...(delta.failureMode !== undefined ? { failureMode: r(delta.failureMode) } : {}),
    ...(delta.notes !== undefined ? { notes: r(delta.notes) } : {}),
    ...(delta.decisions ? { decisions: delta.decisions.map(r) } : {}),
    ...(delta.newPatterns ? { newPatterns: delta.newPatterns.map(r) } : {}),
    ...(delta.newAntiPatterns ? { newAntiPatterns: delta.newAntiPatterns.map(r) } : {}),
  };
}

/** Reasons the delta cannot be written as-is; empty when valid. */
export function validateDelta(delta: RunDelta): string[] {
  const problems: string[] = [];
  if (!WORKFLOW_NAME.test(delta.workflow)) problems.push(`workflow ${JSON.stringify(delta.workflow)} is not a lowercase slug`);
  if (delta.traceId.trim() === "" || /\s/.test(delta.traceId)) problems.push("traceId is empty or contains whitespace");
  if (!ISO_DATE.test(delta.date) || Number.isNaN(Date.parse(`${delta.date}T00:00:00Z`))) problems.push(`date ${JSON.stringify(delta.date)} is not YYYY-MM-DD`);
  if (!OUTCOMES.includes(delta.outcome)) problems.push(`outcome ${JSON.stringify(delta.outcome)} is not PASS/FAIL/HALT/NOT_RUN`);
  if ((delta.outcome === "FAIL" || delta.outcome === "HALT") && !delta.failureMode) problems.push(`a ${delta.outcome} delta must name its failure mode`);
  for (const [field, value] of [["durationMinutes", delta.durationMinutes], ["tokensUsed", delta.tokensUsed]] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) problems.push(`${field} must be a non-negative number`);
  }
  return problems;
}

export interface RecordLearningInput {
  readonly consumerRoot: string;
  readonly delta: RunDelta;
  readonly options?: LearnOptions;
}

/** Redacts, validates and writes the delta. Never throws. */
export function recordLearning(input: RecordLearningInput): LearningResult {
  const delta = redactDelta(input.delta);
  const problems = validateDelta(delta);
  if (problems.length > 0) return { kind: "failed", failure_mode: "learn.invalid_delta", detail: problems.join("; ") };
  try {
    const result = runLearnPhase({ consumerRoot: input.consumerRoot, delta, ...(input.options ? { options: input.options } : {}) });
    return { kind: "recorded", entryHeading: result.entryHeading, learn: result };
  } catch (cause) {
    return { kind: "failed", failure_mode: "learn.write_failed", detail: redactText(cause instanceof Error ? cause.message : String(cause)) };
  }
}
