// `terafactory record-outcome` — harness-mode utility. After a
// harness LLM finishes driving a workflow, it calls this to write
// the institutional-memory delta (mandatory learn exit phase).
//
// CRITICAL: PASS outcomes are cross-checked against runtime state.
// The CLI rejects `--outcome PASS` for build (and verify, when its
// step graph is in place) when any step in the playbook is not
// `state: complete` in the per-story state files. This is the
// chokepoint that prevents the "I shipped 1/14 stories" dodge —
// claiming PASS without delivering the work is structurally
// impossible.


import type { Outcome, WorkflowName, RunDelta } from "../memory/learn.ts";
import { recordLearning } from "../memory/record-learning.ts";

const VALID_OUTCOMES: readonly Outcome[] = ["PASS", "FAIL", "HALT", "NOT_RUN"];

const HELP = `terafactory record-outcome — write a workflow's run delta to AGENTS.memory.md

Usage:
  terafactory record-outcome --workflow <name> --trace <id> --outcome <kind>
                             [--date YYYY-MM-DD] [--failure-mode <str>]
                             [--duration-minutes <n>] [--tokens <n>]
                             [--station <id>] [--notes "<free-form text>"]

  --workflow         label of the process, e.g. unit | certify | release
  --trace            the workflow's trace ID (TERA_TRACE_ID)
  --outcome          PASS | FAIL | HALT | NOT_RUN
  --date             ISO date (defaults to today)
  --failure-mode     when --outcome HALT (or FAIL), the failure_mode key
  --duration-minutes wall-clock duration
  --tokens           tokens used in this run
  --station          the station whose outcome this is (builder, inspector)
  --notes            free-form text appended to the entry body

Redacts and validates the delta, then writes it and runs the consolidation
pass (factory/guardrails.md §8). A delta that fails validation is not written.
`;

interface ParsedArgs {
  readonly workflow?: WorkflowName;
  readonly trace?: string;
  readonly outcome?: Outcome;
  readonly date?: string;
  readonly failureMode?: string;
  readonly durationMinutes?: number;
  readonly tokens?: number;
  readonly notes?: string;
  readonly station?: string;
}

function parseArgs(args: readonly string[]): ParsedArgs {
  const out: {
    workflow?: WorkflowName;
    trace?: string;
    outcome?: Outcome;
    date?: string;
    failureMode?: string;
    durationMinutes?: number;
    tokens?: number;
    notes?: string;
    station?: string;
  } = {};
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const value = args[i + 1];
    if (!flag) break;
    switch (flag) {
      case "--workflow":
        if (value && /^[a-z][a-z0-9-]*$/.test(value)) {
          out.workflow = value;
        }
        i += 1;
        break;
      case "--trace":
        if (value) out.trace = value;
        i += 1;
        break;
      case "--outcome":
        if (value && (VALID_OUTCOMES as readonly string[]).includes(value)) {
          out.outcome = value as Outcome;
        }
        i += 1;
        break;
      case "--date":
        if (value) out.date = value;
        i += 1;
        break;
      case "--failure-mode":
        if (value) out.failureMode = value;
        i += 1;
        break;
      case "--duration-minutes":
        if (value) out.durationMinutes = parseFloat(value);
        i += 1;
        break;
      case "--tokens":
        if (value) out.tokens = parseInt(value, 10);
        i += 1;
        break;
      case "--notes":
        if (value) out.notes = value;
        i += 1;
        break;
      case "--station":
        if (value) out.station = value;
        i += 1;
        break;
      default:
        // unknown flag — ignore for forward compatibility
        break;
    }
  }
  return out;
}

export async function runRecordOutcomeCommand(args: readonly string[]): Promise<number> {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(HELP);
    return 0;
  }

  const parsed = parseArgs(args);
  if (!parsed.workflow || !parsed.trace || !parsed.outcome) {
    process.stderr.write(
      `terafactory record-outcome: --workflow, --trace, and --outcome are required.\n\n${HELP}`,
    );
    return 64;
  }

  const date = parsed.date ?? new Date().toISOString().slice(0, 10);

  const delta: RunDelta = {
    workflow: parsed.workflow,
    traceId: parsed.trace,
    date,
    outcome: parsed.outcome,
    ...(parsed.failureMode ? { failureMode: parsed.failureMode } : {}),
    ...(parsed.durationMinutes !== undefined ? { durationMinutes: parsed.durationMinutes } : {}),
    ...(parsed.tokens !== undefined ? { tokensUsed: parsed.tokens } : {}),
    ...(parsed.notes ? { notes: parsed.notes } : {}),
    ...(parsed.station ? { station: parsed.station } : {}),
  };

  const recorded = recordLearning({ consumerRoot: process.cwd(), delta });
  if (recorded.kind === "failed") {
    process.stderr.write(`terafactory record-outcome: ${recorded.failure_mode}: ${recorded.detail}\n`);
    return 1;
  }
  const result = recorded.learn;
  process.stdout.write(`recorded: ${result.entryHeading}\n`);
  if (result.consolidation) {
    const c = result.consolidation;
    if (c.deduplicatedPairs > 0) process.stdout.write(`consolidation: ${c.deduplicatedPairs} dedupes\n`);
    if (c.promoted.length > 0) process.stdout.write(`consolidation: ${c.promoted.length} promoted\n`);
    if (c.archived.length > 0) process.stdout.write(`consolidation: ${c.archived.length} archived\n`);
  }
  if (result.archiveWritten) process.stdout.write(`archive written: ${result.archiveWritten}\n`);
  process.stdout.write("project-context.md regenerated\n");
  return 0;
}
