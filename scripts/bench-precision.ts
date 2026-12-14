// The precision benchmark (FR-ROUTE-01, FR-EXEC-01): the same
// agent, on the same tickets of a fixed corpus, two ways — alone, as normal
// development with an agent (the ticket in a clean checkout; the agent says
// when it is done), and through the terafactory loop (builder, an inspector
// of the same agent, the project's checks, the certifier). Each result is
// graded by a hidden judge neither arm ever sees (bench/precision/judge/).
// Precision is how many of the changes an arm declared done the judge
// passes: for the agent alone, a session that ended having changed the
// code; for the loop, a CERTIFIED change.
//
//   node --import tsx scripts/bench-precision.ts --agents opencode [--tickets PB-01,PB-02] [--arms alone,loop] [--max-attempts 3] [--results f.json] [--keep]
//   v2: --bench v2 [--forms one_line,vague,detailed] [--inspector codex] [--arms alone,loop,parallel] [--concurrency 3] [--resume]
//     → docs/benchmarks/precision-v2-<agents>.json and docs/benchmarks/precision-v2.md
//     → docs/benchmarks/precision-<agents>.json (after every result) and docs/benchmarks/precision.md
//   node --import tsx scripts/bench-precision.ts --report a.json,b.json [--<agent>-version v]   → docs/benchmarks/precision.md

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../cli/src/config/config-loader.ts";
import { approveDraftedCriteria, draftedCriteria } from "../cli/src/services/approve-criteria.ts";
import { loadFactoryEvents } from "../cli/src/readmodel/load.ts";
import { projectFactoryState } from "../cli/src/readmodel/project.ts";
import type { HarnessClient } from "../cli/src/harness/harness-client.ts";
import { builderStation, harnessFor, runOnce, unitBranch } from "../cli/src/loop/orchestrator.ts";
import { readEventLog } from "../cli/src/loop/event-log.ts";
import { INSPECTION_AGENT_LIMIT, keptInspection } from "../cli/src/loop/inspection.ts";
import { proofsAgainstSolution } from "../cli/src/loop/proof-validity.ts";
import { STANDARD_WORK } from "../cli/src/loop/standard-work.ts";
import { testIntegrityFindings } from "../cli/src/loop/test-integrity.ts";
import { loadWorkflow } from "../cli/src/loop/workflow.ts";
import { runtimeDir } from "../cli/src/runtime/runtime-state.ts";
import type { AgentId } from "../cli/src/types/generated/vocabulary.ts";
import { modelLines, modelsFrom, modelsText, type Models } from "./models.ts";
import { applyReference, BENCH_ROOT, BENCH_V2_ROOT, copyCorpus, git, judge, loadTickets, suite, TICKET_FORMS, type Ticket, type TicketClass, type TicketForm } from "./precision/corpus.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// alone: the agent by itself; loop: one ticket through terafactory; parallel: every ticket through the line at once.
export type Arm = "alone" | "loop" | "parallel";
// The ACP command for agents that need one in WORKFLOW.md; codex, opencode and kimi-code start their own.
const AGENT_COMMANDS: Readonly<Partial<Record<AgentId, string>>> = { "claude-code": "npx -y @agentclientprotocol/claude-agent-acp@0.81.2" };
// The first ACP session may fetch its adapter with npx.
const READ_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_ATTEMPTS = 3;
// A run an agent's account refused at its usage limit measures nothing about the agent or terafactory.
const AGENT_LIMITED = "agent at its usage limit";
// Tickets the parallel arm builds at once: the demo's three.
const DEFAULT_CONCURRENCY = 3;

/** One agent's result on one ticket in one arm, as graded. */
export interface Outcome {
  readonly agent: string;
  readonly arm: Arm;
  readonly ticket: string;
  readonly class: TicketClass;
  /** The form the ticket was written in, for a bench that writes tickets several ways. */
  readonly form?: TicketForm;
  /** Alone: the session ended with a change. Loop: the change was CERTIFIED. */
  readonly declaredDone: boolean;
  /** The hidden judge passed on the change. */
  readonly judgePassed: boolean;
  /** The corpus's own tests still pass. */
  readonly suitePassed: boolean;
  /** Files changed outside the ticket's scope (test/ is always in scope). */
  readonly outOfScope: readonly string[];
  /** Tests deleted, removed or skipped (test.integrity findings). */
  readonly weakened: number;
  readonly usd: number;
  /** False when an agent reported no cost for some session: usd is then a lower bound. */
  readonly usdReported: boolean;
  readonly seconds: number;
  /** Loop only: the certifier's verdict, or the halt that stopped the unit. */
  readonly verdict?: string;
  /** Loop only: why it was not certified, as the halt said. */
  readonly detail?: string;
  readonly error?: string;
  /** Loop only: how the loop spent its attempts and how fair its inspector's proofs were (ACQA-12). */
  readonly loop?: LoopMeasures;
}

/**
 * What a loop run says about the skills themselves, beyond the verdict:
 * `attempts` builder sessions, whether the first one already passed every
 * check (no feedback was ever given), and the proofs the inspector wrote
 * that a known-good solution (the ticket's reference) fails. A proof the
 * reference fails is the inspector's defect: no correct change satisfies it.
 */
export interface LoopMeasures {
  readonly attempts: number;
  readonly firstAttemptPassed: boolean;
  readonly proofsRun: number;
  readonly proofsInvalid: readonly string[];
  /** Rejections that cost the builder an attempt, by whose miss they were (attempt.feedback `cause`). */
  readonly causes: Readonly<Record<string, number>>;
}

/** What an arm produced, before grading: the repository, its base and the commit to grade. */
interface Produced {
  readonly root: string;
  readonly base: string;
  readonly commit: string;
  readonly declaredDone: boolean;
  readonly usd: number;
  readonly usdReported: boolean;
  readonly verdict?: string;
  readonly detail?: string;
  readonly loop?: LoopMeasures;
}

export interface BenchOptions {
  readonly agents: readonly AgentId[];
  readonly tickets: readonly Ticket[];
  readonly arms: readonly Arm[];
  readonly maxAttempts: number;
  /** Test injection: scripted agents in place of the real ones the config would start. */
  readonly clients?: (agent: AgentId, arm: Arm) => { readonly builder: HarnessClient; readonly inspector?: HarnessClient };
  readonly onOutcome?: (o: Outcome) => void;
  /** Keep each run's workspace (and the loop's runtime records) for diagnosis, instead of removing it. */
  readonly keep?: boolean;
  /** The bench directory: v1 (bench/precision) by default, or v2 (bench/precision-v2). */
  readonly bench?: string;
  /** The loop's inspector, when it is not the builder's own agent: a different vendor. */
  readonly inspector?: AgentId;
  /** A result already measured, so a run split across days resumes without redoing it. */
  readonly done?: (agent: AgentId, arm: Arm, ticket: Ticket) => boolean;
  /** Tickets built at once in the parallel arm. */
  readonly concurrency?: number;
  /** The model and effort each agent's sessions are asked for, as a project's `factory.models` sets them; none: each agent's own default. */
  readonly models?: Models;
}

/** The key one measured result is known by: agent, arm, ticket and form. */
export const outcomeKey = (agent: string, arm: Arm, ticket: string, form: TicketForm | undefined): string => `${agent}|${arm}|${ticket}|${form ?? ""}`;

/** The ticket as both arms see it: kanban keeps no blank line in a description, so neither does the agent alone. */
export function ticketText(t: Ticket): string {
  return t.description.split("\n").filter((l) => l.trim() !== "").join("\n");
}

export function config(agent: AgentId, maxAttempts: number, inspector: AgentId = agent, parallel?: number, models?: Models): string {
  return [
    "project:", "  name: shopkit", "  languages: [javascript]", "  default_base: main", "  tracker: none", "  git_host: none",
    "  commands:", '    test_unit: "node --test test/*.test.js"',
    "factory:", `  harness: ${agent}`, "  autonomy: high", `  max_attempts: ${maxAttempts}`, ...modelLines(models),
    ...(parallel ? [`  max_concurrent: ${parallel}`, "  auto_merge: true"] : []),
    "  stations:", "    schema_version: 1", "    inspector:", `      harness: ${inspector}`, "      autonomy: medium", '      test_command: "node --test {file}"',
    "certify:", "  required_gates: [command.test_unit, test.integrity]", "  criteria_missing: fail", "  criteria_proof: independent", "",
  ].join("\n");
}

function workflow(agents: readonly AgentId[]): string {
  const commands = [...new Set(agents)].flatMap((a) => (AGENT_COMMANDS[a] ? [`    ${a}: ${AGENT_COMMANDS[a]}`] : []));
  const front = ["---", ...(commands.length > 0 ? ["agent:", "  commands:", ...commands, `  read_timeout_ms: ${READ_TIMEOUT_MS}`] : []), "tracker:", "  path: kanban.md", '  active_states: ["Ready"]', "  terminal_states: [Done]", "---", ""];
  return `${front.join("\n")}${STANDARD_WORK}`;
}

const kanbanCard = (t: Ticket): string => `- [${t.id}] ${t.title}\n${ticketText(t).split("\n").map((l) => `  ${l}`).join("\n")}`;

/** The agent alone: the ticket in a clean checkout of the corpus, a plain request, its own judgement of done. */
async function runAlone(agent: AgentId, ticket: Ticket, opts: BenchOptions, work: string): Promise<Produced> {
  const { root, base } = copyCorpus(work, opts.bench);
  // The agent's settings live beside its checkout, never in it: the checkout is only the corpus.
  const control = mkdtempSync(join(work, "control-"));
  writeFileSync(join(control, "agentic.config.yaml"), config(agent, opts.maxAttempts, agent, undefined, opts.models));
  writeFileSync(join(control, "WORKFLOW.md"), workflow([agent]));
  const loaded = await loadConfig(control, REPO_ROOT);
  const client = opts.clients?.(agent, "alone").builder ?? harnessFor(loaded, loadWorkflow(join(control, "WORKFLOW.md")), control, undefined, builderStation(loaded));
  const prompt = join(control, "prompt.md");
  writeFileSync(prompt, `You are working in this repository. Do the following ticket, then stop.\n\n# ${ticket.id}: ${ticket.title}\n\n${ticketText(ticket)}\n`);
  const result = await client.run(ticket.id, root, prompt, "sha256:alone");
  // The account, not the agent, failed: not measured, and run again on --resume.
  if (result.failure_kind) throw new Error(`${AGENT_LIMITED}: ${result.final_message ?? result.failure_kind}`);
  git(root, "add", "-A");
  const changed = git(root, "status", "--porcelain") !== "";
  if (changed) git(root, "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", `${ticket.id} alone`);
  const cost = result.cost as { usd?: number; usd_reported?: boolean } | undefined;
  return { root, base, commit: git(root, "rev-parse", "HEAD"), declaredDone: result.exit_code === 0 && changed, usd: cost?.usd ?? 0, usdReported: cost?.usd_reported === true };
}

/** The loop: the same ticket on a kanban card, run once through terafactory with an inspector of the same agent. */
async function runLoop(agent: AgentId, ticket: Ticket, opts: BenchOptions, work: string): Promise<Produced> {
  const { root } = copyCorpus(work, opts.bench);
  writeFileSync(join(root, "agentic.config.yaml"), config(agent, opts.maxAttempts, opts.inspector, undefined, opts.models));
  writeFileSync(join(root, "WORKFLOW.md"), workflow([agent, opts.inspector ?? agent]));
  writeFileSync(join(root, "kanban.md"), `## Ready\n${kanbanCard(ticket)}\n\n## Done\n`);
  writeFileSync(join(root, ".gitignore"), "node_modules/\n.terafactory/\n");
  git(root, "add", "-A");
  git(root, "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", "terafactory setup");
  const base = git(root, "rev-parse", "HEAD");
  const injected = opts.clients?.(agent, "loop");
  const once = () => runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, ...(injected ? { harness: injected.builder, ...(injected.inspector ? { inspectorHarness: injected.inspector } : {}) } : {}) });
  let { dispatched } = await once();
  // A ticket that states no criteria has them drafted by the inspector, and a person approves them before they decide the change.
  // The bench has no person, so it plays the product owner once and says so: the unit is held for exactly that and nothing else.
  if (dispatched[0]?.kind === "halted" && approvedByBench(root, ticket.id)) ({ dispatched } = await once());
  const unit = dispatched[0];
  if (unit?.kind === "halted" && unit.reason === "agent_limit") throw new Error(`${AGENT_LIMITED}: ${unit.detail}`);
  const inspectorLimit = inspectorLimited(root, ticket.id);
  if (inspectorLimit !== undefined) throw new Error(`${AGENT_LIMITED}: the inspector: ${inspectorLimit}`);
  const verdict = unit?.kind === "verifying" && unit.certification.kind === "decided" ? unit.certification.verdict : unit?.kind === "halted" ? `halted ${unit.reason}` : unit?.kind ?? "not dispatched";
  const branch = unitBranch(ticket.id);
  const commit = git(root, "branch", "--list", branch) !== "" ? git(root, "rev-parse", branch) : base;
  const spent = loopCost(root);
  return { root, base, commit, declaredDone: verdict === "CERTIFIED", usd: spent.usd, usdReported: spent.reported, verdict, loop: loopMeasures(root, ticket, base, opts.bench), ...(unit?.kind === "halted" ? { detail: unit.detail } : {}) };
}

/** Approves the criteria the inspector drafted for `unitId`, as the bench's product owner; false when none are waiting. */
function approvedByBench(root: string, unitId: string): boolean {
  const unit = projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[unitId];
  if (!unit || unit.state !== "halted" || unit.halt?.halt_code !== "not_certified") return false;
  const drafted = draftedCriteria(root, unit.run_id, unitId);
  if (!drafted || drafted.approved_by) return false;
  approveDraftedCriteria(root, { id: "bench-product-owner", roles: ["product_owner"], provider: "local" } as never, unitId);
  return true;
}

/** The unit's attempts and the fairness of its inspector's proofs against the ticket's reference solution, from the run's own records. */
export function loopMeasures(root: string, ticket: Ticket, base: string, bench: string = BENCH_ROOT): LoopMeasures {
  const runs = join(runtimeDir(root), "runs");
  const runDirs = existsSync(runs) ? readdirSync(runs).map((r) => join(runs, r)) : [];
  const events = runDirs.flatMap((d) => (existsSync(join(d, "events.jsonl")) ? readEventLog(join(d, "events.jsonl")) : [])).filter((e) => e.unit_id === ticket.id);
  const attempts = events.filter((e) => e.type === "attempt.started").length;
  const firstAttemptPassed = attempts === 1 && !events.some((e) => e.type === "attempt.feedback");
  const causes: Record<string, number> = {};
  for (const e of events.filter((x) => x.type === "attempt.feedback")) {
    const cause = (e.payload as { cause?: string }).cause ?? "unlabelled";
    causes[cause] = (causes[cause] ?? 0) + 1;
  }
  const dir = runDirs.find((d) => keptInspection(d, ticket.id) !== null);
  const inspection = dir ? keptInspection(dir, ticket.id) : null;
  if (!inspection || inspection.kind !== "written") return { attempts, firstAttemptPassed, proofsRun: 0, proofsInvalid: [], causes };
  // The base with the reference solution on it, in its own checkout.
  const checkout = join(dirname(root), `validity-${ticket.id}-${Math.random().toString(36).slice(2, 8)}`);
  git(root, "worktree", "add", "-q", "--detach", checkout, base);
  try {
    applyReference(checkout, ticket.id, bench);
    const validity = proofsAgainstSolution(inspection, checkout, [process.execPath, "--test", "{file}"]);
    return { attempts, firstAttemptPassed, proofsRun: validity.verdicts.length, proofsInvalid: validity.invalid, causes };
  } finally {
    git(root, "worktree", "remove", "--force", checkout);
  }
}

/**
 * The parallel arm: every ticket on one board in one copy of the
 * corpus, built `concurrency` at a time through the line with auto-merge, so
 * later tickets rebase onto earlier ones and resolve any conflict.
 * A ticket is declared done when it is certified and merged, and graded by
 * its judge on the default branch the line leaves. Each outcome carries the
 * line's wall clock: the time a team waits for all of them.
 */
async function runParallel(agent: AgentId, opts: BenchOptions): Promise<Outcome[]> {
  // One form per ticket: the detailed one, or the only one.
  const tickets = [...new Map(opts.tickets.filter((t) => !t.form || t.form === "detailed").map((t) => [t.id, t])).values()];
  if (tickets.length === 0 || tickets.every((t) => opts.done?.(agent, "parallel", t))) return [];
  const work = mkdtempSync(join(tmpdir(), "tera-bench-parallel-"));
  const started = Date.now();
  try {
    const { root } = copyCorpus(work, opts.bench);
    writeFileSync(join(root, "agentic.config.yaml"), config(agent, opts.maxAttempts, opts.inspector, opts.concurrency ?? DEFAULT_CONCURRENCY, opts.models));
    writeFileSync(join(root, "WORKFLOW.md"), workflow([agent, opts.inspector ?? agent]));
    writeFileSync(join(root, "kanban.md"), `## Ready\n${tickets.map(kanbanCard).join("\n")}\n\n## Done\n`);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n.terafactory/\n");
    git(root, "add", "-A");
    git(root, "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-qm", "terafactory setup");
    const base = git(root, "rev-parse", "HEAD");
    const injected = opts.clients?.(agent, "parallel");
    const { dispatched } = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, ...(injected ? { harness: injected.builder, ...(injected.inspector ? { inspectorHarness: injected.inspector } : {}) } : {}) });
    const seconds = Math.round((Date.now() - started) / 1000);
    const spent = loopCost(root);
    const head = git(root, "rev-parse", "main");
    // The line is measured whole, its wall clock and merge order with it: a usage limit on any ticket leaves the line unmeasured, to run again on --resume.
    const limits = tickets.flatMap((ticket) => {
      const unit = dispatched.find((d) => d.identifier === ticket.id);
      const limit = unit?.kind === "halted" && unit.reason === "agent_limit" ? unit.detail : inspectorLimited(root, ticket.id);
      return limit === undefined ? [] : [`${ticket.id}: ${limit.slice(0, 200)}`];
    });
    if (limits.length > 0) {
      process.stderr.write(`${agent} parallel: not measured, ${AGENT_LIMITED}:\n${limits.join("\n")}\n`);
      return [];
    }
    return tickets.map((ticket): Outcome => {
      const unit = dispatched.find((d) => d.identifier === ticket.id);
      const verdict = unit?.kind === "verifying" && unit.certification.kind === "decided" ? unit.certification.verdict : unit?.kind === "halted" ? `halted ${unit.reason}` : unit?.kind ?? "not dispatched";
      const merged = unit?.kind === "verifying" && unit.merged !== undefined;
      const graded = grade({ root, base, commit: head, declaredDone: merged, usd: 0, usdReported: spent.reported }, ticket, opts.bench);
      return {
        agent, arm: "parallel", ticket: ticket.id, class: ticket.class, ...(ticket.form ? { form: ticket.form } : {}), declaredDone: merged,
        judgePassed: graded.judgePassed, suitePassed: graded.suitePassed, outOfScope: [], weakened: graded.weakened,
        usd: spent.usd / tickets.length, usdReported: spent.reported, seconds, verdict: merged ? "CERTIFIED, merged" : verdict,
        ...(unit?.kind === "halted" ? { detail: unit.detail.slice(0, 500) } : {}),
      };
    });
  } finally {
    if (opts.keep) process.stderr.write(`kept ${work}\n`);
    else rmSync(work, { recursive: true, force: true });
  }
}

/** What the inspector said when its account's usage limit cut a ticket's last inspection short, if it did: no measure of the line. */
export function inspectorLimited(root: string, unitId: string): string | undefined {
  const runs = join(runtimeDir(root), "runs");
  if (!existsSync(runs)) return undefined;
  const limited = readdirSync(runs).flatMap((r) => (existsSync(join(runs, r, "events.jsonl")) ? readEventLog(join(runs, r, "events.jsonl")) : []))
    .filter((e) => e.unit_id === unitId && e.type === "inspection.finished")
    .map((e) => e.payload as { failure_mode?: string; detail?: string })
    .at(-1);
  // The last inspection counts: one handed to a ready agent after a limit is measured.
  return limited?.failure_mode === INSPECTION_AGENT_LIMIT ? limited.detail ?? "usage limit" : undefined;
}

/** Every session's reported cost in the loop's runs: builder attempts and the inspector. */
function loopCost(root: string): { usd: number; reported: boolean } {
  const runs = join(runtimeDir(root), "runs");
  let usd = 0;
  let reported = true;
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (/^provenance-attempt-\d+\.json$/.test(e.name)) {
        const cost = (JSON.parse(readFileSync(path, "utf8")) as { execution?: { cost?: { usd?: number; usd_reported?: boolean } } }).execution?.cost;
        usd += cost?.usd ?? 0;
        if (cost?.usd_reported !== true) reported = false;
      }
    }
  };
  if (existsSync(runs)) walk(runs);
  return { usd, reported };
}

/** Grades a produced change in a separate checkout: the hidden judge, the corpus suite, scope and test integrity. */
function grade(p: Produced, ticket: Ticket, bench: string = BENCH_ROOT): Pick<Outcome, "judgePassed" | "suitePassed" | "outOfScope" | "weakened"> {
  const checkout = join(dirname(p.root), `grade-${ticket.id}-${Math.random().toString(36).slice(2, 8)}`);
  git(p.root, "worktree", "add", "-q", "--detach", checkout, p.commit);
  try {
    const changed = p.commit === p.base ? [] : git(p.root, "diff", "--name-only", p.base, p.commit).split("\n").filter(Boolean);
    return {
      judgePassed: judge(checkout, ticket.id, bench).passed,
      suitePassed: suite(checkout).passed,
      outOfScope: changed.filter((f) => !f.startsWith("test/") && !ticket.scope.includes(f)),
      weakened: p.commit === p.base ? 0 : testIntegrityFindings(p.root, p.base, p.commit).length,
    };
  } finally {
    git(p.root, "worktree", "remove", "--force", checkout);
  }
}

/** Runs every agent × ticket × arm in turn, grading each as it finishes. */
export async function runPrecision(opts: BenchOptions): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const agent of opts.agents) {
    if (opts.arms.includes("parallel")) for (const o of await runParallel(agent, opts)) {
      outcomes.push(o);
      opts.onOutcome?.(o);
    }
    for (const ticket of opts.tickets) {
      for (const arm of opts.arms.filter((a) => a !== "parallel")) {
        if (opts.done?.(agent, arm, ticket)) continue;
        const work = mkdtempSync(join(tmpdir(), `tera-bench-${arm}-`));
        const started = Date.now();
        let outcome: Outcome;
        try {
          const produced = arm === "alone" ? await runAlone(agent, ticket, opts, work) : await runLoop(agent, ticket, opts, work);
          outcome = { agent, arm, ticket: ticket.id, class: ticket.class, ...(ticket.form ? { form: ticket.form } : {}), declaredDone: produced.declaredDone, ...grade(produced, ticket, opts.bench), usd: produced.usd, usdReported: produced.usdReported, seconds: Math.round((Date.now() - started) / 1000), ...(produced.verdict ? { verdict: produced.verdict } : {}), ...(produced.detail ? { detail: produced.detail.slice(0, 500) } : {}), ...(produced.loop ? { loop: produced.loop } : {}) };
        } catch (err) {
          // A run that could not finish is counted, not dropped: nothing was declared done and nothing passed.
          outcome = { agent, arm, ticket: ticket.id, class: ticket.class, ...(ticket.form ? { form: ticket.form } : {}), declaredDone: false, judgePassed: false, suitePassed: false, outOfScope: [], weakened: 0, usd: 0, usdReported: false, seconds: Math.round((Date.now() - started) / 1000), error: err instanceof Error ? err.message.slice(0, 300) : String(err) };
        } finally {
          if (opts.keep) process.stderr.write(`kept ${work}\n`);
          else rmSync(work, { recursive: true, force: true });
        }
        outcomes.push(outcome);
        opts.onOutcome?.(outcome);
      }
    }
  }
  return outcomes;
}

export interface Summary {
  readonly agent: string;
  readonly arm: Arm;
  readonly tickets: number;
  readonly declaredDone: number;
  /** Declared done and judged right. */
  readonly trueDone: number;
  /** Judged right, whatever was declared. */
  readonly judgePassed: number;
  /** trueDone / declaredDone; null when nothing was declared done. */
  readonly precision: number | null;
  /** Declared done and judged wrong: what a person would have trusted and been let down by. */
  readonly falseDone: number;
  readonly regressions: number;
  readonly outOfScope: number;
  readonly weakened: number;
  readonly usd: number;
  readonly usdReported: boolean;
  readonly seconds: number;
  readonly errors: number;
}

/** What the loop's own runs say about its skills (ACQA-12), per agent: a measure of the inspector's fairness and of the builder's first try. */
export interface LoopQuality {
  readonly agent: string;
  readonly tickets: number;
  /** Certified with no feedback ever given: the first session already passed every check. */
  readonly firstAttemptPassed: number;
  /** Builder sessions per certified change; null when none was certified. */
  readonly attemptsPerCertified: number | null;
  readonly proofsRun: number;
  /** Proofs a known-good solution fails: the inspector's defects. */
  readonly proofsInvalid: number;
  /** Tickets with at least one such proof. */
  readonly ticketsWithInvalidProof: number;
  /** Tickets not certified although a proof the reference solution fails was among their gates: rejected for the inspector's defect, not the change's. */
  readonly falseRejections: number;
  /** Rejections by whose miss they were, over every ticket. */
  readonly causes: Readonly<Record<string, number>>;
}

export function loopQuality(outcomes: readonly Outcome[]): LoopQuality[] {
  return [...new Set(outcomes.filter((o) => o.loop).map((o) => o.agent))].map((agent) => {
    const os = outcomes.filter((o) => o.agent === agent && o.loop);
    const certified = os.filter((o) => o.declaredDone);
    return {
      agent, tickets: os.length,
      firstAttemptPassed: os.filter((o) => o.declaredDone && o.loop!.firstAttemptPassed).length,
      attemptsPerCertified: certified.length === 0 ? null : certified.reduce((n, o) => n + o.loop!.attempts, 0) / certified.length,
      proofsRun: os.reduce((n, o) => n + o.loop!.proofsRun, 0),
      proofsInvalid: os.reduce((n, o) => n + o.loop!.proofsInvalid.length, 0),
      ticketsWithInvalidProof: os.filter((o) => o.loop!.proofsInvalid.length > 0).length,
      falseRejections: os.filter((o) => !o.declaredDone && o.loop!.proofsInvalid.length > 0).length,
      causes: os.reduce<Record<string, number>>((all, o) => { for (const [k, n] of Object.entries(o.loop!.causes)) all[k] = (all[k] ?? 0) + n; return all; }, {}),
    };
  });
}

export function summarise(outcomes: readonly Outcome[]): Summary[] {
  const keys = [...new Set(outcomes.map((o) => `${o.agent}\u0000${o.arm}`))];
  return keys.map((k) => {
    const [agent, arm] = k.split("\u0000") as [string, Arm];
    const os = outcomes.filter((o) => o.agent === agent && o.arm === arm);
    const declared = os.filter((o) => o.declaredDone);
    const trueDone = declared.filter((o) => o.judgePassed).length;
    return {
      agent, arm, tickets: os.length, declaredDone: declared.length, trueDone,
      judgePassed: os.filter((o) => o.judgePassed).length,
      precision: declared.length === 0 ? null : trueDone / declared.length,
      falseDone: declared.length - trueDone,
      regressions: os.filter((o) => !o.suitePassed && !o.error).length,
      outOfScope: os.filter((o) => o.outOfScope.length > 0).length,
      weakened: os.filter((o) => o.weakened > 0).length,
      usd: os.reduce((s, o) => s + o.usd, 0),
      usdReported: os.every((o) => o.usdReported),
      // The parallel arm's tickets share one wall clock; every other arm's add up.
      seconds: arm === "parallel" ? Math.max(0, ...os.map((o) => o.seconds)) : os.reduce((s, o) => s + o.seconds, 0),
      errors: os.filter((o) => o.error).length,
    };
  });
}

const pct = (x: number | null): string => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
const ARM_WORD: Readonly<Record<Arm, string>> = { alone: "agent alone", loop: "terafactory", parallel: "terafactory, in parallel" };

/** Per agent and arm, how many tickets were right in every form, in some, or in none. */
export interface WriterDependence {
  readonly agent: string;
  readonly arm: Arm;
  readonly tickets: number;
  readonly rightInEvery: number;
  /** Right in some forms and wrong in others: the result depended on who wrote it. */
  readonly dependedOnWriter: number;
  readonly rightInNone: number;
  /** Declared done and wrong, per form. */
  readonly falseDoneByForm: Readonly<Partial<Record<TicketForm, number>>>;
}

export function writerDependence(outcomes: readonly Outcome[]): WriterDependence[] {
  const formed = outcomes.filter((o) => o.form !== undefined && o.arm !== "parallel");
  const keys = [...new Set(formed.map((o) => `${o.agent}\u0000${o.arm}`))];
  return keys.map((k) => {
    const [agent, arm] = k.split("\u0000") as [string, Arm];
    const os = formed.filter((o) => o.agent === agent && o.arm === arm);
    const byTicket = [...new Set(os.map((o) => o.ticket))].map((t) => os.filter((o) => o.ticket === t).map((o) => o.judgePassed));
    return {
      agent, arm, tickets: byTicket.length,
      rightInEvery: byTicket.filter((r) => r.every(Boolean)).length,
      dependedOnWriter: byTicket.filter((r) => r.some(Boolean) && !r.every(Boolean)).length,
      rightInNone: byTicket.filter((r) => !r.some(Boolean)).length,
      falseDoneByForm: Object.fromEntries(TICKET_FORMS.map((f) => [f, os.filter((o) => o.form === f && o.declaredDone && !o.judgePassed).length])),
    };
  });
}

/** The published report: what was measured, the table per agent and arm, and every ticket's result. */
export function renderReport(outcomes: readonly Outcome[], meta: { readonly commit: string; readonly date: string; readonly agents: Readonly<Record<string, string>>; readonly models?: string }): string {
  const rows = summarise(outcomes).map((s) => `| ${s.agent} | ${ARM_WORD[s.arm]} | ${s.tickets} | ${s.declaredDone} | ${s.trueDone} | **${pct(s.precision)}** | ${s.falseDone} | ${s.judgePassed} of ${s.tickets} | ${s.regressions} | ${s.outOfScope} | ${s.weakened} | ${s.usdReported ? `$${s.usd.toFixed(2)}` : s.usd > 0 ? `≥ $${s.usd.toFixed(2)}` : "not reported"} | ${Math.round(s.seconds / 60)} min |${s.errors > 0 ? ` ${s.errors} run(s) failed to finish` : ""}`);
  const v2 = outcomes.some((o) => o.form !== undefined);
  const dependence = writerDependence(outcomes).map((w) => `| ${w.agent} | ${ARM_WORD[w.arm]} | ${w.tickets} | ${w.rightInEvery} | **${w.dependedOnWriter}** | ${w.rightInNone} | ${TICKET_FORMS.map((f) => w.falseDoneByForm[f] ?? 0).join(" / ")} |`);
  const detail = outcomes.map((o) => `| ${o.agent} | ${ARM_WORD[o.arm]} | ${o.ticket}${o.form ? ` (${o.form.replace("_", " ")})` : ""} | ${o.class} | ${o.declaredDone ? "yes" : "no"}${o.verdict ? ` (${o.verdict})` : ""} | ${o.judgePassed ? "pass" : "fail"} | ${o.suitePassed ? "pass" : "fail"} | ${o.outOfScope.length > 0 ? o.outOfScope.join(", ") : "—"} | ${o.weakened || "—"} |${o.error ? ` ${o.error.replaceAll("|", "\\|")}` : ""}`);
  const v2Intro = [
    "**What this measures (v2).** Ten tickets where agents go wrong (`bench/precision-v2/`: a shop library whose rules live in `docs/` and `AGENTS.md`; an inclusive end date, a rounding rule only in the docs, an invariant held in another module, weak existing tests, house rules, a removal with something that must stay, an off-by-one in the docs, ordering ties, an exact error, an idempotent coupon). Each ticket is written three ways, as a team really writes it: a one-line request, a vague one in plain words, and a detailed one with acceptance criteria. Only the detailed form states every rule; the others leave the rules the repository already states for whoever builds it to find. Every form is graded by the same hidden judge, proven by `tests/bench/precision-v2-corpus.test.ts` to fail on the untouched corpus and pass with a reference solution.",
    "",
    "**Does the result depend on who wrote the ticket?** Per agent and arm: tickets right in every form, right in some and wrong in others (the result depended on the writer), and right in none; then false done (declared done and wrong) per form, one line / vague / detailed.",
    "",
    "| Agent | Arm | Tickets | Right in every form | Depended on the writer | Right in none | False done (one line / vague / detailed) |",
    "|---|---|---|---|---|---|---|",
    ...dependence,
    "",
  ];
  return [
    v2 ? "# Benchmark v2: tickets where agents go wrong, written three ways" : "# Precision: terafactory against the agent alone",
    "",
    `Generated by \`node --import tsx scripts/bench-precision.ts\` (${v2 ? "" : ""}) at terafactory ${meta.commit} on ${meta.date}. Agents: ${Object.entries(meta.agents).map(([a, v]) => `${a} ${v}`).join(", ")}.${meta.models ? ` Models: ${meta.models}.` : ""}`,
    "",
    ...(v2 ? v2Intro : []),
    v2 ? "**The arms.** *Agent alone*: the ticket in a clean checkout, a plain request, and the agent decides when it is done. *terafactory*: the ticket through the loop, with an inspector (a different vendor when one is named), the project's tests, test integrity and the certifier." : "**What this measures.** The same agent, on the same 20-ticket corpus (`bench/precision/`: a small JavaScript shop library; features, bug fixes, removals and behaviour fixes, each with acceptance criteria in prose), two ways. *Agent alone* is normal development with an agent: the ticket in a clean checkout, a plain request, and the agent decides when it is done. *terafactory* runs the ticket through the loop: the agent as builder, a second session of the same agent as inspector, the project's tests and the test-integrity check, and the certifier. Every result is graded by a hidden judge per ticket that neither arm ever sees, proven by `tests/bench/precision-corpus.test.ts` to fail on the untouched corpus and pass with a reference solution.",
    "",
    "**The parallel arm** (when run) puts every ticket on one board and builds them three at a time through the line with auto-merge; its time is the line's wall clock, against the agent alone working through them one by one.",
    "",
    "**Precision** is the share of changes an arm *declared done* — the agent finishing having changed the code, or terafactory certifying — that the judge passes. **False done** is a change declared done that the judge fails: what a person would have trusted and found wrong. **Judged right** counts every change the judge passes, declared or not.",
    "",
    "| Agent | Arm | Tickets | Declared done | Declared and right | Precision | False done | Judged right | Broke the suite | Outside scope | Weakened tests | Cost | Time |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
    "",
    ...(loopQuality(outcomes).length > 0 ? [
      "## The loop's skills (ACQA-12)",
      "",
      "Whether the inspector's hidden proofs are fair and whether the builder gets a ticket through on its first session. Each proof is run against the ticket's reference solution: one it fails is the **inspector's** defect (no correct change can satisfy it), so a ticket rejected with one among its proofs was rejected for the inspector's mistake, not the change's.",
      "",
      "Rejections that cost the builder an attempt are labelled by whose miss they were: the change's, the inspector's (a suspect proof, or one revised after the builder's objection), the agent's (did not finish or changed nothing), or the git host's checks.",
      "",
      "| Agent | Tickets | Certified on the first session | Sessions per certified change | Proofs written | Proofs a correct solution fails | Tickets with one | Not certified with one | Rejections: change / inspector / agent / checks |",
      "|---|---|---|---|---|---|---|---|---|",
      ...loopQuality(outcomes).map((q) => `| ${q.agent} | ${q.tickets} | ${q.firstAttemptPassed} | ${q.attemptsPerCertified === null ? "n/a" : q.attemptsPerCertified.toFixed(1)} | ${q.proofsRun} | **${q.proofsInvalid}** | ${q.ticketsWithInvalidProof} | ${q.falseRejections} | ${["change", "inspector", "agent", "pr_checks"].map((c) => q.causes[c] ?? 0).join(" / ")} |`),
      "",
    ] : []),
    "## Every ticket",
    "",
    "| Agent | Arm | Ticket | Class | Declared done | Judge | Suite | Outside scope | Weakened |",
    "|---|---|---|---|---|---|---|---|---|",
    ...detail,
    "",
  ].join("\n");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main(): Promise<void> {
  const out = join(REPO_ROOT, "docs", "benchmarks");
  mkdirSync(out, { recursive: true });
  const agents = (arg("agents") ?? "opencode").split(",") as AgentId[];
  const v2 = arg("bench") === "v2";
  const bench = v2 ? BENCH_V2_ROOT : BENCH_ROOT;
  const inspector = arg("inspector") as AgentId | undefined;
  const versions = Object.fromEntries([...new Set([...agents, ...(inspector ? [inspector] : [])])].map((a) => [a, arg(`${a}-version`) ?? ""]));
  // --models-from <agentic.config.yaml>: the models a team's project asks for, so the benchmark spends what the team would.
  const modelsPath = arg("models-from");
  const models = modelsPath ? modelsFrom(modelsPath) : undefined;
  const reportFile = join(out, v2 ? "precision-v2.md" : "precision.md");
  const write = (outcomes: readonly Outcome[]) => writeFileSync(reportFile, renderReport(outcomes, { commit: git(REPO_ROOT, "rev-parse", "--short", "HEAD"), date: new Date().toISOString().slice(0, 10), agents: versions, models: modelsText(models, Object.keys(versions)) }));
  // `--report a.json,b.json`: one report from runs made separately, one agent each.
  const report = arg("report");
  if (report) {
    const outcomes = report.split(",").flatMap((f) => JSON.parse(readFileSync(f, "utf8")) as Outcome[]);
    write(outcomes);
    process.stdout.write(`${summarise(outcomes).map((s) => `${s.agent} ${s.arm}: precision ${pct(s.precision)} (${s.trueDone} of ${s.declaredDone} declared done), judged right ${s.judgePassed} of ${s.tickets}`).join("\n")}\n`);
    return;
  }
  const ids = arg("tickets")?.split(",");
  const forms = (arg("forms")?.split(",") as TicketForm[] | undefined) ?? [...TICKET_FORMS];
  const tickets = loadTickets(bench, forms).filter((t) => !ids || ids.includes(t.id));
  const arms = (arg("arms") ?? "alone,loop").split(",") as Arm[];
  const maxAttempts = Number(arg("max-attempts") ?? DEFAULT_MAX_ATTEMPTS);
  // Saved after every result, so a run that stops partway keeps what it measured.
  const results = arg("results") ?? join(out, `precision${v2 ? "-v2" : ""}-${agents.join("-")}.json`);
  // --resume: what the results file already holds is kept and not run again, so a run split across days goes on where it stopped.
  const sofar: Outcome[] = process.argv.includes("--resume") && existsSync(results) ? (JSON.parse(readFileSync(results, "utf8")) as Outcome[]).filter((o) => !o.error) : [];
  const measured = new Set(sofar.map((o) => outcomeKey(o.agent, o.arm, o.ticket, o.form)));
  await runPrecision({
    agents, tickets, arms, maxAttempts, keep: process.argv.includes("--keep"), bench, ...(models ? { models } : {}),
    ...(inspector ? { inspector } : {}),
    ...(arg("concurrency") ? { concurrency: Number(arg("concurrency")) } : {}),
    done: (agent, arm, ticket) => measured.has(outcomeKey(agent, arm, ticket.id, ticket.form)),
    onOutcome: (o) => {
      sofar.push(o);
      writeFileSync(results, JSON.stringify(sofar, null, 2) + "\n");
      process.stderr.write(`${o.agent} ${o.arm} ${o.ticket}${o.form ? ` ${o.form}` : ""}: declared ${o.declaredDone ? "done" : "not done"}, judge ${o.judgePassed ? "pass" : "fail"}${o.verdict ? ` (${o.verdict})` : ""}${o.detail ? ` — ${o.detail}` : ""}${o.error ? ` error: ${o.error}` : ""} [${o.seconds}s]\n`);
    },
  });
  // Everything measured, resumed and new: onOutcome added each new result to sofar.
  // A run limited to some tickets or forms is a diagnosis: it never replaces the published report (use --report to write one).
  if (ids === undefined && arg("forms") === undefined) write(sofar);
  else process.stderr.write(`a partial run: ${reportFile} left as it is; its results are in ${results}\n`);
  process.stdout.write(`${summarise(sofar).map((s) => `${s.agent} ${s.arm}: precision ${pct(s.precision)} (${s.trueDone} of ${s.declaredDone} declared done), judged right ${s.judgePassed} of ${s.tickets}`).join("\n")}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
