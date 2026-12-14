// The agent's own plan and reasoning, as both protocols report them
// (design.md §11.1): Codex `turn/plan/updated` and reasoning items,
// ACP `plan` and `agent_thought_chunk` updates. Written into the redacted
// transcript as `[plan]` and `[reasoning]` lines, so the transcript stays
// the one record a replay reads; the builder's plan also becomes an
// `agent.plan_updated` event for the card. Shown, never approved (G.1).

export type PlanStatus = "pending" | "in_progress" | "completed";
export interface PlanEntry {
  readonly step: string;
  readonly status: PlanStatus;
}

export const PLAN_PREFIX = "[plan] ";
export const REASONING_PREFIX = "[reasoning] ";
// A plan a card and a tab can show: enough for any real plan, bounded so a runaway agent cannot bloat the log.
export const PLAN_MAX_ENTRIES = 50;
export const PLAN_STEP_MAX_CHARS = 300;

const STATUS: Readonly<Record<string, PlanStatus>> = { pending: "pending", inProgress: "in_progress", in_progress: "in_progress", completed: "completed" };

function entriesOf(raw: unknown, stepKey: "step" | "content"): PlanEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const entries = raw.flatMap((e) => {
    const r = e as Record<string, unknown>;
    const step = typeof r[stepKey] === "string" ? (r[stepKey] as string).replace(/\s+/g, " ").trim() : "";
    const status = typeof r.status === "string" ? STATUS[r.status] : undefined;
    return step !== "" && status ? [{ step: step.length > PLAN_STEP_MAX_CHARS ? `${step.slice(0, PLAN_STEP_MAX_CHARS - 1)}…` : step, status }] : [];
  });
  return entries.slice(0, PLAN_MAX_ENTRIES);
}

/** Codex `turn/plan/updated` params `{ plan: [{ step, status: pending | inProgress | completed }] }`. */
export function codexPlan(params: Record<string, unknown>): PlanEntry[] | null {
  return entriesOf(params.plan, "step");
}

/** ACP `plan` update `{ entries: [{ content, priority, status: pending | in_progress | completed }] }`. */
export function acpPlan(update: Record<string, unknown>): PlanEntry[] | null {
  return entriesOf(update.entries, "content");
}

/** The transcript line for a plan update. */
export function planLine(entries: readonly PlanEntry[]): string {
  return `${PLAN_PREFIX}${JSON.stringify(entries)}`;
}

/** The plan a transcript line carries, or null for any other line (or one that does not parse). */
export function parsePlanLine(line: string): PlanEntry[] | null {
  if (!line.startsWith(PLAN_PREFIX)) return null;
  try {
    return entriesOf(JSON.parse(line.slice(PLAN_PREFIX.length)), "step");
  } catch {
    // A plan line cut or altered on disk is not a plan; the rest of the transcript still reads.
    return null;
  }
}

/** One transcript line of reasoning; whitespace folded, since a line is the transcript's unit. */
export function reasoningLine(text: string): string | null {
  const folded = text.replace(/\s+/g, " ").trim();
  return folded === "" ? null : `${REASONING_PREFIX}${folded}`;
}

/** Steps done and in all, for the card. */
export function planProgress(entries: readonly PlanEntry[]): { readonly done: number; readonly total: number } {
  return { done: entries.filter((e) => e.status === "completed").length, total: entries.length };
}
