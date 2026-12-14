// `terafactory audit` (W12-AUDIT-001, FR-AUDIT-01, design.md §14.5):
// verify the per-run event chains and the halt-log chain, export a run's
// chained events for a SIEM, and rotate runs past audit.retention_days.

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { terafactoryRoot } from "../adapters/loader.ts";
import { summarizeVerification, verifyChain } from "../audit/chain-verifier.ts";
import { expiredRuns, exportRunJsonl, listRuns, runEventsPath, verifyEventChain } from "../audit/event-chain.ts";
import { ConfigLoadError, loadConfig } from "../config/config-loader.ts";

const HELP = `terafactory audit — verify and export the tamper-evident audit trail

Usage:
  terafactory audit verify [--run <run_id>]
      Recompute every run's event chain (or one run's) and the halt-log chain.
      Reports deletion, insertion and mutation anywhere. Exit 0 only if intact.
  terafactory audit export --run <run_id> [--format jsonl]
      Print the run's chained events as JSON lines (prev_hash / content_hash
      included). Exit 1 (after printing) if the chain does not verify.
  terafactory audit prune [--apply]
      List terminal runs, reconstructed provenance records and copies of
      shared telemetry older than audit.retention_days; delete them only
      with --apply (docs/data-inventory.md).
`;

const EXIT_OK = 0;
const EXIT_BROKEN = 1;
const EXIT_ERROR = 2;
const EXIT_USAGE = 64;

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function verify(args: readonly string[], cwd: string): number {
  const only = flag(args, "--run");
  const runs = only ? [only] : listRuns(cwd);
  if (only && !listRuns(cwd).includes(only)) {
    process.stderr.write(`terafactory audit: no run ${only}\n`);
    return EXIT_USAGE;
  }
  let intact = true;
  for (const runId of runs) {
    const v = verifyEventChain(runEventsPath(cwd, runId));
    intact &&= v.ok;
    process.stdout.write(`run ${runId}: ${v.ok ? "intact" : "BROKEN"} (${v.events} events${v.truncatedTail ? ", truncated tail ignored" : ""})\n`);
    for (const b of v.breaks) process.stdout.write(`  ${b.kind} at ${b.line === 0 ? "head" : `line ${b.line}`}: ${b.detail}\n`);
  }
  if (!only) {
    const halt = verifyChain(cwd);
    intact &&= halt.status === "ok" || halt.status === "no-chain";
    process.stdout.write(`${summarizeVerification(halt)}\n`);
  }
  return intact ? EXIT_OK : EXIT_BROKEN;
}

function exportRun(args: readonly string[], cwd: string): number {
  const runId = flag(args, "--run");
  const format = flag(args, "--format") ?? "jsonl";
  if (!runId || format !== "jsonl") {
    process.stderr.write(HELP);
    return EXIT_USAGE;
  }
  if (!listRuns(cwd).includes(runId)) {
    process.stderr.write(`terafactory audit: no run ${runId}\n`);
    return EXIT_USAGE;
  }
  process.stdout.write(exportRunJsonl(cwd, runId));
  const v = verifyEventChain(runEventsPath(cwd, runId));
  if (!v.ok) {
    process.stderr.write(`terafactory audit: run ${runId} chain is BROKEN — ${v.breaks.map((b) => b.kind).join(", ")}\n`);
    return EXIT_BROKEN;
  }
  return EXIT_OK;
}

async function prune(args: readonly string[], cwd: string, now: Date): Promise<number> {
  let retentionDays: number;
  try {
    retentionDays = (await loadConfig(cwd, terafactoryRoot())).audit.retention_days;
  } catch (cause) {
    if (!(cause instanceof ConfigLoadError)) throw cause;
    process.stderr.write(`terafactory audit prune: ${cause.message}\n`);
    return EXIT_ERROR;
  }
  const expired = expiredRuns(cwd, retentionDays, now);
  const apply = args.includes("--apply");
  for (const runId of expired) {
    if (apply) rmSync(dirname(runEventsPath(cwd, runId)), { recursive: true, force: true });
    process.stdout.write(`${apply ? "deleted" : "would delete"} run ${runId} (terminal, older than ${retentionDays} days)\n`);
  }
  // What else the data inventory keeps for the same period (FR-REG-06).
  const files = [join(cwd, ".terafactory", "provenance", "external"), join(cwd, ".terafactory", "telemetry", "shared")].flatMap((dir) => expiredFiles(dir, retentionDays, now));
  for (const file of files) {
    if (apply) rmSync(file, { force: true });
    process.stdout.write(`${apply ? "deleted" : "would delete"} ${relative(cwd, file)} (older than ${retentionDays} days)\n`);
  }
  if (expired.length === 0 && files.length === 0) process.stdout.write("no runs past retention\n");
  return EXIT_OK;
}

/** Files directly under `dir` last written before the retention cutoff. */
function expiredFiles(dir: string, retentionDays: number, now: Date): string[] {
  if (!existsSync(dir)) return [];
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  return readdirSync(dir).map((f) => join(dir, f)).filter((f) => statSync(f).isFile() && statSync(f).mtimeMs < cutoff).sort();
}

export async function runAuditCommand(args: readonly string[], cwd: string = process.cwd(), now: Date = new Date()): Promise<number> {
  switch (args[0]) {
    case "verify":
      return verify(args.slice(1), cwd);
    case "export":
      return exportRun(args.slice(1), cwd);
    case "prune":
      return prune(args.slice(1), cwd, now);
    default:
      process.stdout.write(HELP);
      return args[0] === "--help" || args[0] === "-h" || args.length === 0 ? EXIT_OK : EXIT_USAGE;
  }
}
