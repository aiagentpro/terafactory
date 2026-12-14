// What the agent is doing right now, as typed harness.activity events
// (design.md §8.2). Both runner clients already see every message,
// command and tool call as it happens; the same lines that go to the
// transcript become one redacted activity line each, coalesced so a burst of
// tool calls costs the event log and the floor a few events, not hundreds.

import { redactText } from "./redaction.ts";
import { parsePlanLine, type PlanEntry } from "./plan.ts";
import type { PayloadHarnessActivity } from "../types/generated/events/harness-activity.ts";

// The payload's maxLength: a card shows one line.
export const ACTIVITY_MAX_CHARS = 300;
// One activity event per unit at most this often; well inside the 2 s event-to-visible budget (NFR-PERF-01).
export const ACTIVITY_COALESCE_MS = 500;

const KIND_OF_PREFIX: readonly [string, PayloadHarnessActivity["kind"]][] = [
  ["[agent] ", "message"],
  ["[command] ", "command"],
  ["[file-change] ", "file_change"],
  ["[tool-call] ", "tool_call"],
];

/**
 * A transcript line as an activity, or null for the session's own
 * bookkeeping ([thread/start], [turn/completed], approvals...). Redacted and
 * cut to one bounded line before anything else sees it.
 */
export function activityOf(line: string): PayloadHarnessActivity | null {
  for (const [prefix, kind] of KIND_OF_PREFIX) {
    if (!line.startsWith(prefix)) continue;
    const text = redactText(line.slice(prefix.length)).replace(/\s+/g, " ").trim();
    if (text === "") return null;
    return { kind, text: text.length > ACTIVITY_MAX_CHARS ? `${text.slice(0, ACTIVITY_MAX_CHARS - 1)}…` : text };
  }
  return null;
}

export interface ActivityRecorder {
  /** Offers one transcript line; bookkeeping lines are ignored. */
  readonly push: (line: string) => void;
  /** Writes any held line now; call when the attempt ends. */
  readonly flush: () => void;
}

/**
 * Coalesces a unit's activity: the first line after a quiet spell is written
 * at once, later ones within ACTIVITY_COALESCE_MS are held and only the
 * newest is written when the window closes. So the floor always ends on the
 * latest line, and never waits longer than the window for it.
 */
export function activityRecorder(
  write: (a: PayloadHarnessActivity) => void,
  opts: { readonly coalesceMs?: number; readonly now?: () => number; /** Each plan the agent reports, as it reports it. */ readonly onPlan?: (entries: PlanEntry[]) => void } = {},
): ActivityRecorder {
  const window = opts.coalesceMs ?? ACTIVITY_COALESCE_MS;
  const now = opts.now ?? Date.now;
  let lastAt = Number.NEGATIVE_INFINITY;
  let held: PayloadHarnessActivity | null = null;
  let timer: NodeJS.Timeout | undefined;
  const emit = (a: PayloadHarnessActivity): void => {
    lastAt = now();
    write(a);
  };
  const flush = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (held) {
      const a = held;
      held = null;
      emit(a);
    }
  };
  return {
    push: (line) => {
      const plan = opts.onPlan ? parsePlanLine(line) : null;
      if (plan) return opts.onPlan!(plan);
      const a = activityOf(line);
      if (!a) return;
      const since = now() - lastAt;
      if (since >= window && !held) return emit(a);
      held = a;
      // Unref: a held line never keeps the process alive; the attempt's end flushes it.
      timer ??= setTimeout(flush, Math.max(0, window - since)).unref();
    },
    flush,
  };
}
