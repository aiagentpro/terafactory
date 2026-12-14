// `terafactory bootstrap` (BOOT.1-BOOT.4): runs the project, repairs its
// recipe until the project's own exit codes agree, records the baseline, and
// turns what it could not fix into findings the person applies, raises as
// stories, or dismisses. Every step is an event with a trace id (F.2); the
// result is the project's own exit codes, never an agent's opinion.

import { existsSync } from "node:fs";
import { userInfo } from "node:os";

import { terafactoryRoot } from "../adapters/loader.ts";
import { applyFinding, ApplyError } from "../bootstrap/apply.ts";
import { readFindings, writeFindings, type Finding } from "../bootstrap/findings.ts";
import { dismiss, findingsMarkdown, raiseStory, type TrackerTarget } from "../bootstrap/recommend.ts";
import { progressLine } from "../bootstrap/progress.ts";
import { bootstrapProject } from "../bootstrap/run.ts";
import { isReady } from "../bootstrap/types.ts";
import { loadConfig } from "../config/config-loader.ts";
import { redactText } from "../harness/redaction.ts";
import { newTraceId } from "../runtime/runtime-state.ts";
import { floorControls, readOnlyAgent } from "../services/control-context.ts";
import { policyLanding, type ConfigChangeActor } from "../services/config-commit.ts";

const HELP = `terafactory bootstrap — prove the project builds and tests, and record how

Usage:
  terafactory bootstrap [run] [flags]   run the project, repair its recipe, record the baseline
  terafactory bootstrap findings        list what could not be fixed, with fixes [--json | --markdown]
  terafactory bootstrap raise <id|--all>  raise a finding (or every open one) as a story in the tracker
  terafactory bootstrap apply <id>      apply a finding's fix and commit it (on a policy branch for review when the project has a remote)
  terafactory bootstrap dismiss <id> --reason <why>

Flags (run):
  --no-repair        probe the seed only; no agent is asked
  --no-holdout       do not derive holdout runners
  --from-config      start from runner.environment instead of a fresh seed
  --write            commit the proven recipe (on a policy branch for review when the project has a remote), and raise stories as bootstrap.recommendations says
  --require-sandbox  refuse to run the project's code on this machine (always set on the hosted platform)
  --base <ref>       the revision to prove (default: project.default_base)
  --json             print the result as JSON
  --events           print each event as one JSON line on stderr, in place of the progress lines

Exit: 0 proven (green, or green with a recorded baseline), 1 not converged, 2 error, 3 needs input.
`;

const flag = (args: readonly string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

function who(): ConfigChangeActor {
  return { id: `cli:${userInfo().username}`, roles: ["engineering_lead"] };
}

async function trackerTarget(root: string): Promise<TrackerTarget> {
  const config = await loadConfig(root, terafactoryRoot());
  const controls = existsSync(`${root}/WORKFLOW.md`) ? floorControls(root, config) : undefined;
  if (controls?.tracker.kind === "kanban") return { kind: "kanban", path: controls.tracker.kanbanPath, keyPrefix: controls.tracker.keyPrefix };
  const impl = config.project.tracker;
  if (impl && impl !== "none") return { kind: "adapter", impl, projectKey: config.project.tracker_key, issueType: config.project.tracker_issue_types.story, terafactoryRoot: terafactoryRoot(), ...(controls && controls.tracker.backlogStates.length > 0 ? { backlogStates: controls.tracker.backlogStates } : {}) };
  return { kind: "none" };
}

const line = (f: Finding): string => `  ${f.id}  ${f.severity.padEnd(6)} ${f.status.padEnd(9)} ${f.title}${f.ticket ? `  → ${f.ticket}` : ""}`;

export async function runBootstrapCommand(args: readonly string[], root = process.cwd()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) return process.stdout.write(HELP), 0;
  const sub = args[0] && !args[0]!.startsWith("-") ? args[0]! : "run";
  const rest = sub === "run" && args[0] !== "run" ? args : args.slice(1);
  try {
    if (sub === "run") return await runProject(rest, root);
    if (sub === "findings") {
      const f = readFindings(root).findings;
      if (rest.includes("--json")) process.stdout.write(`${JSON.stringify(f, null, 2)}\n`);
      else if (rest.includes("--markdown")) process.stdout.write(findingsMarkdown(f));
      else if (f.length === 0) process.stdout.write("No findings. Run `terafactory bootstrap` first.\n");
      else process.stdout.write(`${f.map(line).join("\n")}\n\nraise one: terafactory bootstrap raise <id>   apply: terafactory bootstrap apply <id>   dismiss: terafactory bootstrap dismiss <id> --reason "..."\n`);
      return 0;
    }
    const file = readFindings(root);
    const byId = (id: string | undefined): Finding | undefined => file.findings.find((x) => x.id === id);
    if (sub === "raise") {
      const target = await trackerTarget(root);
      const targets = rest.includes("--all") ? file.findings.filter((x) => x.status === "open" && x.ticket === undefined) : [byId(rest[0])].filter((x): x is Finding => x !== undefined);
      if (targets.length === 0) return process.stderr.write(`no such open finding: ${rest[0] ?? "(none)"}\n`), 2;
      let next = [...file.findings];
      for (const t of targets) {
        const r = await raiseStory(root, t, target);
        process.stdout.write(r.ok ? `${t.id} raised as ${r.ticket}\n` : `${t.id} not raised: ${r.reason}\n`);
        if (r.ok) next = next.map((x) => (x.id === t.id ? { ...x, status: "raised" as const, ticket: r.ticket } : x));
      }
      writeFindings(root, { ...file, findings: next });
      return 0;
    }
    if (sub === "apply") {
      const f = byId(rest[0]);
      if (!f) return process.stderr.write(`no such finding: ${rest[0] ?? "(none)"}\n`), 2;
      const landing = policyLanding(root);
      const r = await applyFinding(root, terafactoryRoot(), f, who());
      writeFindings(root, { ...file, findings: file.findings.map((x) => (x.id === f.id ? { ...x, status: "applied" as const } : x)) });
      process.stdout.write(r.committed ? `${f.id} applied ${landing}.\n` : `${f.id}: nothing to change.\n`);
      return 0;
    }
    if (sub === "dismiss") {
      const f = byId(rest[0]);
      const reason = flag(rest, "--reason");
      if (!f || !reason) return process.stderr.write("usage: terafactory bootstrap dismiss <id> --reason <why>\n"), 2;
      writeFindings(root, { ...file, findings: file.findings.map((x) => (x.id === f.id ? dismiss(x, who().id, reason, new Date()) : x)) });
      process.stdout.write(`${f.id} dismissed.\n`);
      return 0;
    }
    process.stderr.write(`unknown bootstrap command: ${sub}\n${HELP}`);
    return 2;
  } catch (err) {
    if (err instanceof ApplyError) return process.stderr.write(`${redactText(err.message)} (${err.failure_mode})\n`), 2;
    const fm = (err as { failure_mode?: string }).failure_mode;
    process.stderr.write(`${redactText(err instanceof Error ? err.message : String(err))}${fm ? ` (${fm})` : ""}\n`);
    return 2;
  }
}


// An empty project is not a failure: there is nothing to prove until its walking skeleton merges.
const OUTCOME_EXIT = { green: 0, green_with_baseline: 0, static_proven: 0, empty: 0, unconverged: 1, needs_input: 3 } as const;

async function runProject(args: readonly string[], root: string): Promise<number> {
  const json = args.includes("--json");
  const trace = newTraceId();
  // Read before the run, from the same facts the commit uses: afterwards the checkout may have moved.
  const landing = args.includes("--write") ? policyLanding(root) : "";
  const out = await bootstrapProject({
    root,
    repair: !args.includes("--no-repair"),
    deriveHoldouts: !args.includes("--no-holdout"),
    fromConfig: args.includes("--from-config"),
    write: args.includes("--write"),
    requireSandbox: args.includes("--require-sandbox"),
    ...(flag(args, "--base") ? { base: flag(args, "--base")! } : {}),
    who: who(),
    trace,
    agent: readOnlyAgent,
    tracker: trackerTarget,
    // Progress goes to stderr, so stdout stays the result: readable lines, or with --events the events themselves as JSON lines (principle F.2).
    emit: args.includes("--events")
      ? (event, detail) => process.stderr.write(`${JSON.stringify({ event, ...detail })}\n`)
      : (event, detail) => {
          const l = progressLine(event, detail);
          if (l !== null) process.stderr.write(`${l}\n`);
        },
  });
  const r = out.result;
  if (json) {
    process.stdout.write(`${JSON.stringify({ trace_id: trace, outcome: r.outcome, execution: out.execution, iterations: r.iterations, base_revision: r.base_revision, recipe_digest: r.recipe.provenance?.recipe_digest, stopped: r.stopped, reasons: r.verdict.reasons, blockers: r.verdict.blockers, baseline: r.baseline, findings: out.findings, persisted: out.persisted, raised: out.raised }, null, 2)}\n`);
    return OUTCOME_EXIT[r.outcome];
  }
  const w = (s: string): void => void process.stdout.write(`${s}\n`);
  w(`bootstrap: ${r.outcome} (${out.execution}, ${r.iterations} repair${r.iterations === 1 ? "" : "s"}, revision ${r.base_revision.slice(0, 12)})`);
  for (const ws of r.probe.workspaces) {
    w(`  ${ws.dir === "." ? "(root)" : ws.dir} [${ws.stack}]: ${ws.steps.map((s) => `${s.step} ${s.class}`).join(", ")}`);
  }
  for (const reason of r.verdict.reasons) w(`  - ${reason}`);
  for (const b of r.verdict.blockers) w(`  needs input: ${b.name}: ${b.why}`);
  if (r.stopped) w(`  stopped: ${r.stopped.detail} (${r.stopped.failure_mode})`);
  if (r.baseline) w(`  baseline: ${r.baseline.tests_ran ? `tests ran, ${r.baseline.failing_tests.length} failing, ${r.baseline.flaky_tests.length} flaky` : "no test ran"}; recipe ${r.recipe.provenance?.recipe_digest?.slice(0, 19)}`);
  if (out.persisted) w(out.persisted.committed ? `  recipe written ${landing}${out.persisted.holdout_runners.length > 0 ? `; holdout runners: ${out.persisted.holdout_runners.join(", ")}` : ""}` : "  recipe already in the config: nothing to write");
  else if (out.not_written) w(`  ${out.not_written}`);
  else if (isReady(r.outcome)) w("  not written: run again with --write to put the proven recipe in the project's policy");
  const open = out.findings.filter((f) => f.status === "open");
  if (open.length > 0) {
    w(`\n${open.length} finding${open.length === 1 ? "" : "s"}:`);
    for (const f of open) w(line(f));
    w("\nterafactory bootstrap raise <id|--all>   raise as stories     terafactory bootstrap apply <id>   apply a fix     terafactory bootstrap findings");
  }
  for (const x of out.raised) w(x.ticket ? `  raised ${x.id} as ${x.ticket}` : `  could not raise ${x.id}: ${x.reason}`);
  return OUTCOME_EXIT[r.outcome];
}
