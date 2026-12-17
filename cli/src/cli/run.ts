// `terafactory run [--once]` — the factory loop. Inputs: the consumer repository (cwd) with
// agentic.config.yaml, WORKFLOW.md and, for tracker: none, kanban.md.
// `--once` runs one pass and prints one line per ticket; exit 0 every
// dispatched ticket reached verifying or was already dispatched, 3 at least
// one HALTed, 1 the pass could not run (configuration), 64 usage. Without
// `--once` it runs a pass every WORKFLOW.md `polling.interval_ms` (or
// `--interval <seconds>`) until Ctrl-C; exit 1 if another loop already runs.

import { readOnlyAgent } from "../services/control-context.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadWorkflow, MissingWorkflowFileError, WorkflowParseError } from "../loop/workflow.ts";
import { OrchestratorConfigError, runOnce, type RunOnceSummary, type UnitResult } from "../loop/orchestrator.ts";
import { AuditChainBrokenError } from "../audit/event-chain.ts";
import { TrackerReadError } from "../loop/shell-tracker.ts";
import { DEFAULT_POLL_INTERVAL_MS, LineBusyError, readLine, runContinuously } from "../loop/line.ts";
import { assertSameBuild, BuildMismatchError, readFloorStatus } from "../runtime/process-status.ts";
import { ConfigLoadError } from "../config/config-loader.ts";
import { configuredHarness, NO_AGENT_LINE } from "./next-steps.ts";

const HELP = `terafactory run — the factory loop

  terafactory run                  in a terminal: open the floor in the browser
                                   (setting the repository up first if needed)
                                   and run the line behind it until Ctrl-C
  terafactory run --once           one pass, then exit
  terafactory run --no-ui          the loop alone, no floor: a pass every N
  terafactory run [--interval N]   seconds (default: WORKFLOW.md
                                   polling.interval_ms, else 30) until Ctrl-C;
                                   also what runs with no terminal (CI, scripts)

Polls the tracker (kanban.md for tracker: none), dispatches every ready
ticket to the configured coding agent in its own worktree, runs its checks,
certifies it, and records a lesson for each. The continuous loop backs off
after a failing pass and takes no new work while the line is stopped.

Exit codes (--once): 0 all verifying/already dispatched, 3 a ticket HALTed,
1 cannot run, 64 usage. Continuous: 0 on Ctrl-C, 1 another loop is running.
`;

const EXIT_HALTED = 3;

// CERTIFIED reaches `certified`; any other verdict leaves the unit verifying, held, with the reason shown.
function certificationLabel(c: Extract<UnitResult, { kind: "verifying" }>["certification"]): string {
  if (c.kind === "decided") return c.verdict === "CERTIFIED" ? "certified" : `verifying, ${c.verdict}`;
  return `verifying, not certified (${c.failure_mode}: ${c.detail})`;
}

function describe(r: UnitResult): string {
  if (r.kind === "verifying") return `${r.identifier}  ${certificationLabel(r.certification)}${r.merged ? `, merged ${r.merged.slice(0, 7)}` : ""}  (run ${r.runId}, ${r.attempts} attempt(s))`;
  if (r.kind === "halted") return `${r.identifier}  HALT ${r.reason}  (run ${r.runId}) — ${r.detail}`;
  if (r.kind === "triaged") return `${r.identifier}  not planned: read as ${r.reading === "research" ? "a question to research" : "too unclear to plan"}  (run ${r.runId})`;
  if (r.kind === "decomposed") return `${r.identifier}  split into ${r.children.join(", ")}  (run ${r.runId})`;
  if (r.kind === "merged_with_exception") return `${r.identifier}  merged${r.mergedBy ? ` by ${r.mergedBy}` : ""} past ${r.gates.join(", ")} under an exception, not certified  (run ${r.runId})`;
  return `${r.identifier}  skipped  (already ${r.state}, run ${r.runId})`;
}

function report(summary: RunOnceSummary, quietWhenIdle: boolean): void {
  const acted = summary.dispatched.filter((r) => r.kind !== "skipped");
  if (summary.dispatched.length === 0 && summary.waiting.length === 0 && !quietWhenIdle) process.stdout.write("terafactory run: no dispatchable tickets.\n");
  for (const o of summary.outside) process.stdout.write(o.kind === "merged" ? `${o.identifier}  merged${o.mergedBy ? ` by ${o.mergedBy}` : ""} outside the factory, ${o.certified ? "certified" : "not certified"}\n` : `${o.identifier}  HALT pr_closed — pull request #${o.prNumber} was closed without merging\n`);
  for (const r of quietWhenIdle ? acted : summary.dispatched) process.stdout.write(`${describe(r)}\n`);
  if (!quietWhenIdle) for (const w of summary.waiting) process.stdout.write(`${w.identifier}  waiting on ${w.blockedBy.join(", ")}\n`);
  for (const w of summary.writebackErrors) process.stderr.write(`terafactory run: could not write status back to ${w.identifier}: ${w.message}\n`);
  for (const l of summary.learnFailures) process.stderr.write(`terafactory run: learn step failed for ${l.identifier} (${l.failure_mode}): ${l.detail}\n`);
  for (const n of summary.notifyFailures) process.stderr.write(`terafactory run: HALT notification for ${n.identifier} not delivered (${n.reason})\n`);
}

function isConfigError(err: unknown): err is Error {
  return err instanceof OrchestratorConfigError || err instanceof MissingWorkflowFileError || err instanceof WorkflowParseError || err instanceof TrackerReadError || err instanceof AuditChainBrokenError;
}

/** Seconds from --interval, else WORKFLOW.md polling.interval_ms, else Symphony's default. */
function intervalMs(args: readonly string[], cwd: string): number | "invalid" {
  const i = args.indexOf("--interval");
  if (i >= 0) {
    const seconds = Number(args[i + 1]);
    return Number.isFinite(seconds) && seconds >= 1 ? Math.round(seconds * 1000) : "invalid";
  }
  const configured = loadWorkflow(join(cwd, "WORKFLOW.md")).config.polling?.["interval_ms"];
  return typeof configured === "number" && configured >= 1000 ? configured : DEFAULT_POLL_INTERVAL_MS;
}

/** Whether `run` serves the floor: someone is at a terminal, no CI, and neither `--once` nor `--no-ui` asked for the bare loop. */
export function opensFloor(args: readonly string[], tty: boolean = process.stdout.isTTY === true, env: NodeJS.ProcessEnv = process.env): boolean {
  return tty && !env["CI"] && !args.includes("--once") && !args.includes("--no-ui") && !args.includes("--interval");
}

export async function runRunCommand(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return 0;
  }
  const cwd = process.cwd();
  // In a terminal, `terafactory run` is the whole product in one command: the floor in the browser, and the line running behind it.
  if (opensFloor(args)) {
    const { runFloorCommand } = await import("./floor.ts");
    return runFloorCommand([], { withLine: true });
  }
  if (!existsSync(join(cwd, "agentic.config.yaml"))) {
    process.stderr.write("terafactory run: there is no agentic.config.yaml here, so this repository is not set up.\nRun `terafactory` in it to set it up in the browser, or `terafactory install` to write the files.\n");
    return 1;
  }
  if (configuredHarness(cwd) === "none") process.stderr.write(`terafactory run: ${NO_AGENT_LINE}\n`);
  try {
    if (args.includes("--once")) {
      // One loop at a time: a pass beside the running line would take its units for stranded.
      const busy = readLine(cwd);
      if (busy && busy.pid !== process.pid) throw new LineBusyError(busy.pid, busy.host);
      assertSameBuild("floor", readFloorStatus(cwd));
      const summary = await runOnce({ repoRoot: cwd, documentAgent: (root) => readOnlyAgent(root) });
      report(summary, false);
      return summary.dispatched.some((r) => r.kind === "halted") ? EXIT_HALTED : 0;
    }
    const interval = intervalMs(args, cwd);
    if (interval === "invalid") {
      process.stderr.write("terafactory run: --interval takes a number of seconds (at least 1).\n");
      return 64;
    }
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    process.stdout.write(`terafactory run: the line is running — a pass every ${Math.round(interval / 1000)} s. Ctrl-C to stop.\n`);
    try {
      await runContinuously({
        consumerRoot: cwd, intervalMs: interval, signal: stop.signal,
        pass: ({ admission, onAdmitted }) => runOnce({ repoRoot: cwd, admission, onAdmitted, documentAgent: (root) => readOnlyAgent(root) }),
        onPass: (summary, error) => (summary ? report(summary, true) : process.stderr.write(`terafactory run: pass failed, backing off — ${error}\n`)),
      });
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    process.stdout.write("terafactory run: the line stopped.\n");
    return 0;
  } catch (err) {
    if (err instanceof LineBusyError || err instanceof BuildMismatchError) {
      process.stderr.write(`terafactory run: ${err.message}\n`);
      return 1;
    }
    if (err instanceof ConfigLoadError) {
      process.stderr.write(`terafactory run: ${err.message}\nRun \`terafactory doctor\` for what to fix.\n`);
      return 1;
    }
    if (isConfigError(err)) {
      process.stderr.write(`terafactory run: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}
