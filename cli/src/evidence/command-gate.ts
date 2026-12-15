// Command gates (W2-CERT-001, FR-VERIFY-01 "gate adapters terafactory runs
// when policy requires a check CI lacks"). A required gate
// named `command.<name>` runs the project's check `<name>`
// (`project.commands.<name>`, ADR-066) in the unit's worktree and records
// one evidence record for the attempt's commit, with the check's own
// per-test report when it has one. The command text comes from the trusted
// policy, never from the branch under test, so an agent cannot weaken the
// check by editing its own config. A check's declared needs (a database, a
// cache) are probed where it runs, before and after: one that does not
// answer makes the record INCONCLUSIVE `environment_unavailable`, a
// failure of the machine rather than of the change.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import { stepsScript, type CheckNeed, type CheckReport, type CheckStep, type ProjectCheck } from "../config/config-loader.ts";
import type { TrustedPolicy } from "../certify/policy-ref.ts";
import { redactText } from "../harness/redaction.ts";
import { globToRegExp } from "../routing/ticket-class.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import { currentEnvironment, environmentFingerprint } from "./binding.ts";
import { runGate, type GateRunResult } from "./gate.ts";
import type { EvidenceStore } from "./store.ts";
import { testReportFrom, type TestReport } from "./test-results.ts";

import type { ServiceProvider, StartedServices } from "../runtime/runner/services.ts";
import { parseDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { COMMAND_GATE_PREFIX, toolsOf } from "../config/checks.ts";
import { hostVenvDir, inHostVenv } from "./host-python.ts";
import { toolchainMismatch } from "./toolchain-mismatch.ts";
export { COMMAND_GATE_PREFIX };
// Output kept per gate: enough for a failing test report, bounded so a chatty build cannot fill the disk.
const MAX_OUTPUT_BYTES = 1024 * 1024;
// The tail of the output shown to the agent as feedback and kept in the record's summary.
const OUTPUT_TAIL_CHARS = 4000;
const LOG_MEDIA_TYPE = "text/plain; charset=utf-8";
// A need is up when a TCP connection to it opens within this bound; a CI service beside the check answers at once.
const NEED_PROBE_TIMEOUT_MS = 3_000;
// The probe's exit when the shell where the check runs has neither bash nor nc: it cannot tell, so it does not block.
const PROBE_UNAVAILABLE_EXIT = 2;
/** Where a check's `narrow` command takes the changed files. */
export const NARROW_FILES = "{files}";
// More changed files than this is not a narrow change: the whole check runs, and no shell line outgrows what a system takes.
const NARROW_FILES_MAX = 200;
// The step a narrowed check of steps runs in place of its own work, after its setup steps.
const NARROW_STEP = "narrow";
/** The record summary reason for a check whose declared need does not answer. */
export const ENVIRONMENT_UNAVAILABLE = "environment_unavailable";
const REPORT_MEDIA_TYPE: Readonly<Record<string, string>> = { "junit-xml": "application/xml", tap: "text/plain; charset=utf-8", "go-test": "text/plain; charset=utf-8", "json-test-reporter": "application/json" };

export interface CommandGateOptions {
  readonly store: EvidenceStore;
  readonly policy: TrustedPolicy;
  readonly worktree: string;
  readonly subject: EvidenceRecord["subject"];
  readonly runId: string;
  readonly unitId: string;
  readonly traceId?: string;
  readonly attemptNo: number;
  /** Per-command wall clock; a command still running at the limit is INCONCLUSIVE. */
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  /** Run only these gate ids (a merge-queue rerun of one stale record). */
  readonly only?: readonly string[];
  /** Also run the pre-checks: the local form of each CI job the policy requires, recorded as not required. */
  readonly preChecks?: boolean;
  /**
   * The files the attempt changed: a check with a `narrow` command runs only what covers them, recorded as
   * scope narrow. Absent, every check runs whole, as the merge queue and certification need.
   */
  readonly changedFiles?: readonly string[];
  /** The station whose commit these gates check; the builder by default. */
  readonly station?: string;
  /** Runs a gate's command where the unit's runner runs sessions; on this host when absent. */
  readonly exec?: GateExec;
  /** The checks run on a network of their unit's own (a sandbox): their services need no turn on this machine's ports. */
  readonly servicesIsolated?: boolean;
  /** The project's secrets a check declares, by name: given to that check alone. */
  readonly secrets?: (names: readonly string[]) => Readonly<Record<string, string>>;
  /** Starts the CI services a check needs when they do not answer (AC2); absent where none can be started. */
  readonly services?: ServiceProvider;
}

/** How a gate's command runs: its shell line, the directory, the time limit and the environment. */
/**
 * `onOutput` is told each chunk as it arrives, for a caller that shows progress; the result still carries all of it.
 * `signal` ends the command early, reported as timed out, for a caller that decides it has seen enough.
 */
/** `names`: the variables of `env` that are the check's own, which a sandbox passes into the command's container. */
export type GateExec = (command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv, onOutput?: (chunk: string) => void, signal?: AbortSignal, names?: readonly string[]) => Promise<ShellRun>;

/** The required gates this producer owns, in policy order. */
export function commandGateIds(policy: TrustedPolicy): readonly string[] {
  return policy.config.certify.required_gates.filter((id) => id.startsWith(COMMAND_GATE_PREFIX));
}

/**
 * The pre-checks: a CI job the policy requires whose local form setup wrote to
 * `project.commands` under the job's name, as `command.<name>` gate ids. CI's own run certifies; the attempt runs
 * the local form before anything is pushed, so what CI would fail on comes back to the agent without a round trip.
 */
export function preCheckIds(policy: TrustedPolicy): readonly string[] {
  const { required_gates: required } = policy.config.certify;
  const commands = policy.config.project.commands;
  return required.filter((name) => Object.hasOwn(commands, name) && !required.includes(`${COMMAND_GATE_PREFIX}${name}`)).map((name) => `${COMMAND_GATE_PREFIX}${name}`);
}

/**
 * Runs every required `command.*` gate of the trusted policy, in order, and
 * returns their evidence records as persisted. A gate whose command is not
 * configured is recorded NOT_RUN; one that exits non-zero FAIL; one that
 * times out or cannot start INCONCLUSIVE. EvidenceStoreError propagates.
 */
export async function runCommandGates(opts: CommandGateOptions): Promise<readonly EvidenceRecord[]> {
  // What the checks write into the worktree (a test report, a rewritten file) is undone after them: a check never changes the change.
  const before = worktreeChanges(opts.worktree);
  try {
    return await runEach(opts);
  } finally {
    if (before) undoChecksWrites(opts.worktree, before);
  }
}

// Reading or restoring a worktree's files is local and quick; a minute bounds a very large one.
const WORKTREE_GIT_TIMEOUT_MS = 60_000;

/** The paths `git status` lists in `worktree` (changed, deleted and untracked; never ignored ones), or null where git cannot tell. */
function worktreeChanges(worktree: string): Map<string, string> | null {
  const r = spawnSync("git", ["status", "--porcelain", "-uall", "-z"], { cwd: worktree, encoding: "utf8", timeout: WORKTREE_GIT_TIMEOUT_MS });
  if (r.status !== 0 || r.error) return null;
  const changes = new Map<string, string>();
  const entries = r.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.length < 4) continue;
    changes.set(entry.slice(3), entry.slice(0, 2));
    // A rename or copy is followed by its old path.
    if (/^[RC]/.test(entry)) i++;
  }
  return changes;
}

/** Restores each tracked file the checks changed or deleted and removes each file they added, leaving what was there before them. */
function undoChecksWrites(worktree: string, before: ReadonlyMap<string, string>): void {
  const after = worktreeChanges(worktree);
  if (!after) return;
  // terafactory's own folder (the evidence just recorded, where the worktree is the repository) is never a check's write.
  const written = [...after].filter(([path, status]) => before.get(path) !== status && !path.startsWith(".terafactory/"));
  const added = written.filter(([, status]) => status === "??").map(([path]) => path);
  const changed = written.filter(([path, status]) => status !== "??" && !before.has(path)).map(([path]) => path);
  for (const path of added) rmSync(join(worktree, path), { force: true });
  const restored = changed.length > 0 ? spawnSync("git", ["checkout", "HEAD", "--", ...changed], { cwd: worktree, encoding: "utf8", timeout: WORKTREE_GIT_TIMEOUT_MS }) : undefined;
  if (written.length > 0) {
    const failed = restored && (restored.status !== 0 || restored.error) ? { failure_mode: "check.undo_failed", detail: redactText(`${restored.stderr ?? ""}${restored.error?.message ?? ""}`.trim()) } : {};
    process.stderr.write(`${JSON.stringify({ event: "check.writes_undone", worktree, added: added.length, restored: changed.length, ...failed })}\n`);
  }
}

async function runEach(opts: CommandGateOptions): Promise<readonly EvidenceRecord[]> {
  const environmentId = environmentFingerprint(currentEnvironment());
  const records: EvidenceRecord[] = [];
  const required = commandGateIds(opts.policy);
  const ids = [...required, ...(opts.preChecks ? preCheckIds(opts.policy) : [])];
  const installs = passInstalls(opts.policy);
  const installed = new Set<string>();
  for (const gateId of ids.filter((id) => !opts.only || opts.only.includes(id))) {
    const name = gateId.slice(COMMAND_GATE_PREFIX.length);
    const declared = Object.hasOwn(opts.policy.config.project.commands, name) ? opts.policy.config.project.commands[name] : undefined;
    const narrow = declared && opts.changedFiles ? narrowed(declared, opts.changedFiles) : null;
    const own = narrow ?? declared;
    const install = installFor(installs, name);
    const check = own && install && !installed.has(install.name) && name !== INSTALL_CHECK && !installs.has(name) ? afterInstall(own, install.check) : own;
    const command = check?.run ?? "";
    records.push(
      await runGate(
        opts.store,
        {
          ...(opts.traceId !== undefined ? { trace_id: opts.traceId } : {}),
          run_id: opts.runId,
          unit_id: opts.unitId,
          attempt_no: opts.attemptNo,
          gate_id: gateId,
          station: opts.station ?? "builder",
          required: required.includes(gateId),
          ...(declared ? { scope: narrow ? ("narrow" as const) : ("full" as const) } : {}),
          subject: opts.subject,
          producer: { command, tool: { name: "terafactory", version: terafactoryVersion() }, environment_id: environmentId, policy_digest: opts.policy.digest },
          inputs: [],
          // Like an ingested check, a local gate's result stays usable for the policy's window.
          freshness_ttl_s: opts.policy.config.certify.freshness_ttl_s,
        },
        () => (command.trim() === "" ? notConfigured(name) : execute(opts, check!, check?.report, check?.needs ?? [])),
      ),
    );
    const steps = records.at(-1)!.summary?.["steps"];
    if (install && Array.isArray(steps) && (steps as StepResult[]).some((s) => s.name === INSTALL_CHECK && s.setup && s.outcome === "PASS")) installed.add(install.name);
  }
  return records;
}

// The project's own install check, as setup's environment proof writes it.
const INSTALL_CHECK = "install";
// A Node install: its dependencies come from the dependency layer; every other stack's from the pass's install.
const NODE_INSTALL = /\b(npm|pnpm|yarn|bun|corepack)\b/;

/**
 * The project's declared installs by check name: `install`, and a monorepo's `<workspace>_install`, each used by the
 * checks of its own workspace. A Node install is left out where a dependency layer provides it, which the local runner has not.
 */
function passInstalls(policy: TrustedPolicy): ReadonlyMap<string, ProjectCheck> {
  const layered = policy.config.factory.runner !== "local";
  return new Map(Object.entries(policy.config.project.commands).filter(([name, check]) =>
    (name === INSTALL_CHECK || name.endsWith(`_${INSTALL_CHECK}`)) && check.run.trim() !== "" && !(layered && NODE_INSTALL.test(check.run))));
}

/** The install a check runs after: the one whose workspace prefix its name starts with, the longest first. */
function installFor(installs: ReadonlyMap<string, ProjectCheck>, name: string): { readonly name: string; readonly check: ProjectCheck } | null {
  const best = [...installs.entries()].map(([key, check]) => ({ name: key, check, prefix: key.slice(0, key.length - INSTALL_CHECK.length) }))
    .filter((i) => name.startsWith(i.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return best ?? null;
}

/**
 * `check` with the project's install as its first setup step: a
 * check runs on the dependencies its install puts in the checkout's Python
 * environment or cache, which last the pass. A check that prepares its own
 * machine (setup steps, as its CI does) is left as it is.
 */
export function afterInstall(check: ProjectCheck, install: ProjectCheck): ProjectCheck {
  if (check.steps?.some((s) => s.setup)) return check;
  const own: CheckStep[] = check.steps ? [...check.steps] : [{ name: "check", run: check.run }];
  const steps: CheckStep[] = [{ name: INSTALL_CHECK, run: install.run, setup: true }, ...own];
  return { ...check, run: stepsScript(steps), steps };
}

/**
 * The check as it runs on `files` alone: its `narrow` command, with
 * the files quoted in place of {files}, instead of its work; a check of steps
 * keeps its setup steps before it. Null when the check has no narrow command,
 * or there are no files or too many to narrow to: then it runs whole.
 */
export function narrowed(check: ProjectCheck, files: readonly string[]): ProjectCheck | null {
  if (check.narrow === undefined || files.length === 0 || files.length > NARROW_FILES_MAX) return null;
  const run = check.narrow.replaceAll(NARROW_FILES, files.map(shellQuote).join(" "));
  if (!check.steps) return { ...check, run };
  const steps = [...check.steps.filter((s) => s.setup), { name: NARROW_STEP, run }];
  return { ...check, run: stepsScript(steps), steps };
}

async function notConfigured(name: string): Promise<GateRunResult> {
  return { outcome: "NOT_RUN", summary: { reason: "not_configured", detail: `project.commands.${name} is not set in the trusted policy` } };
}

/** Where the check's test report lands in the worktree, or null when it has none or the path would leave the worktree. */
function reportPath(opts: CommandGateOptions, check: CheckReport | undefined): string | null {
  if (!check) return null;
  const full = resolve(opts.worktree, check.path);
  const rel = relative(realpathSync(opts.worktree), resolve(realpathSync(opts.worktree), check.path));
  return rel.startsWith("..") || isAbsolute(rel) ? null : full;
}

// A build with a report per test class (Maven's surefire, Gradle) writes thousands of files; a few more than any real project's.
const MAX_REPORT_FILES = 5_000;
// Dependency and VCS folders never hold the check's own report, and walking them would dominate a glob's cost.
const REPORT_WALK_SKIP: ReadonlySet<string> = new Set([".git", "node_modules"]);

// Reports of a whole build together; as large as any real project's, bounded for the evidence store.
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const isGlob = (path: string): boolean => /[*?{]/.test(path);

/** The files a report path names: the one file, or every file a glob (`*`, `**`) matches under the worktree. */
function reportFiles(opts: CommandGateOptions, check: CheckReport | undefined): string[] {
  if (!check) return [];
  if (!isGlob(check.path)) {
    const one = reportPath(opts, check);
    return one ? [one] : [];
  }
  const root = realpathSync(opts.worktree);
  const pattern = globToRegExp(check.path.replace(/^\.\//, ""));
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (out.length >= MAX_REPORT_FILES || REPORT_WALK_SKIP.has(entry.name)) continue;
      const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), entryRel);
      else if (entry.isFile() && pattern.test(entryRel)) out.push(join(dir, entry.name));
    }
  };
  walk(root, "");
  return out.sort();
}

/** A shell line that opens a TCP connection to the need, in sh or bash; exits PROBE_UNAVAILABLE_EXIT when it has no way to. Host and port are schema-checked. */
function probeCommand(need: CheckNeed): string {
  return `if command -v bash >/dev/null 2>&1; then bash -c 'exec 3<>/dev/tcp/${need.host}/${need.port}' 2>/dev/null; elif command -v nc >/dev/null 2>&1; then nc -z -w ${Math.ceil(NEED_PROBE_TIMEOUT_MS / 1000)} ${need.host} ${need.port}; else exit ${PROBE_UNAVAILABLE_EXIT}; fi`;
}

// The shell's exit when a command is not found (POSIX).
const COMMAND_NOT_FOUND_EXIT = 127;
// `command -v` answers at once; a few seconds bounds a slow shell start.
const TOOL_PROBE_TIMEOUT_MS = 5_000;

/** The tools, of those named, that are not installed where `exec` runs commands (AC3). Names are toolsOf's, so safe to quote. */
export async function missingTools(tools: readonly string[], cwd: string, env: NodeJS.ProcessEnv, exec: GateExec = runShell): Promise<string[]> {
  const missing: string[] = [];
  for (const tool of tools) {
    const found = await exec(`command -v '${tool}' >/dev/null 2>&1`, cwd, TOOL_PROBE_TIMEOUT_MS, env);
    if (found.exitCode !== 0) missing.push(tool);
  }
  return missing;
}

/** The needs that do not answer where `exec` runs commands (a runner's exec, else this host). */
export async function unreachableNeeds(needs: readonly CheckNeed[], cwd: string, env: NodeJS.ProcessEnv, exec: GateExec = runShell): Promise<CheckNeed[]> {
  const unmet: CheckNeed[] = [];
  for (const need of needs) {
    const probe = await exec(probeCommand(need), cwd, NEED_PROBE_TIMEOUT_MS, env);
    if (probe.exitCode !== 0 && probe.exitCode !== PROBE_UNAVAILABLE_EXIT) unmet.push(need);
  }
  return unmet;
}

const unmetNeeds = (opts: CommandGateOptions, needs: readonly CheckNeed[]): Promise<CheckNeed[]> => unreachableNeeds(needs, opts.worktree, opts.env ?? process.env, opts.exec);

// What evidence records of a need: where it was looked for, never the environment it is started with.
const needRef = (n: CheckNeed): { name: string; host: string; port: number } => ({ name: n.name, host: n.host, port: n.port });
const needsText = (needs: readonly CheckNeed[]): string => needs.map((n) => `${n.name} at ${n.host}:${n.port}`).join(", ");

async function execute(given: CommandGateOptions, check: ProjectCheck, checkReport: CheckReport | undefined, needs: readonly CheckNeed[]): Promise<GateRunResult> {
  // The secrets this check declares, and no others, join its environment.
  const opts = check.secrets && check.secrets.length > 0 && given.secrets ? { ...given, env: { ...(given.env ?? process.env), ...given.secrets(check.secrets) } } : given;
  // On this machine a need's port is one at a time: a check started by another unit never lends this one its service or its data.
  // In a sandbox each unit has a network of its own, so its checks need no turn.
  return withServicePorts(opts.servicesIsolated ? [] : needs, async () => {
    let missing = await unmetNeeds(opts, needs);
    // A need that names its CI image is started fresh for this check (AC2): here when it does not answer, in a sandbox always.
    const toStart = opts.servicesIsolated ? needs.filter((n) => n.image) : missing.filter((n) => n.image);
    const services = opts.services && toStart.length > 0 ? await opts.services.start(toStart, (ns) => unmetNeeds(opts, ns)) : undefined;
    // A started need is probed where it was started (in a sandbox, by its name on the unit's network), never where it was declared.
    const own = new Set(services?.started ?? []);
    const reached = services ? [...needs.filter((n) => !own.has(n.name)), ...services.needs] : needs;
    try {
      if (services) missing = await unmetNeeds(opts, reached);
      return await executeWith(opts, check, checkReport, reached, missing, services);
    } finally {
      services?.stop();
    }
  });
}

// Enough of the line that names the version mismatch to read it in a halt.
const MISMATCH_LINE_MAX = 300;
// A check holding a shared service longer than this died holding it: its lock is taken over.
const SHARED_LOCK_STALE_MS = 2 * 60 * 60_000;
// How often a check waiting for a shared service looks again.
const SHARED_LOCK_POLL_MS = 1_000;

/** Runs `fn` holding a lock per needed service (host and port), across every line on this machine. */
export async function withServicePorts<T>(shared: readonly CheckNeed[], fn: () => Promise<T>): Promise<T> {
  const locks = [...new Set(shared.map((n) => join(tmpdir(), `tera-service-${n.host.replace(/[^A-Za-z0-9.-]/g, "_")}-${n.port}.lock`)))].sort();
  const held: string[] = [];
  try {
    for (const lock of locks) {
      for (;;) {
        try {
          mkdirSync(lock);
          held.push(lock);
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          if (Date.now() - statSync(lock).mtimeMs > SHARED_LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
          else await new Promise((r) => setTimeout(r, SHARED_LOCK_POLL_MS));
        }
      }
    }
    return await fn();
  } finally {
    for (const lock of held) rmSync(lock, { recursive: true, force: true });
  }
}

async function executeWith(opts: CommandGateOptions, check: ProjectCheck, checkReport: CheckReport | undefined, needs: readonly CheckNeed[], missing: readonly CheckNeed[], services: StartedServices | undefined): Promise<GateRunResult> {
  const command = check.run;
  const started = Date.now();
  const startedServices = services && services.started.length > 0 ? { services_started: [...services.started] } : {};
  // A check whose database is down says nothing about the change: it is not run.
  if (missing.length > 0) {
    const why = services && services.failed.length > 0 ? `; ${services.failed.map((f) => f.detail).join("; ")}` : "";
    return { outcome: "INCONCLUSIVE", summary: { reason: ENVIRONMENT_UNAVAILABLE, detail: `not reachable before the check ran: ${needsText(missing)}${why}`, unmet: missing.map(needRef), ...startedServices } };
  }
  // A report left by an earlier run must never stand in for this one.
  for (const stale of reportFiles(opts, checkReport)) rmSync(stale, { force: true });
  const run = await runCheck(check, opts.worktree, opts.timeoutMs, opts.env ?? process.env, opts.exec, services ? (e) => services.env(e) : undefined);
  const output = redactText(run.output);
  const digest = opts.store.putBlob(output);
  const artifacts: { kind: "log" | "report"; uri: string; digest: string; media_type: string }[] = [{ kind: "log", uri: `blob:${digest}`, digest, media_type: LOG_MEDIA_TYPE }];
  let tests: TestReport | undefined;
  if (checkReport && (isGlob(checkReport.path) || reportPath(opts, checkReport) !== null)) {
    const format = checkReport.format;
    const files = reportFiles(opts, checkReport).filter((f) => existsSync(f) && statSync(f).size <= MAX_OUTPUT_BYTES);
    const text = files.length > 0 ? redactText(files.map((f) => readFileSync(f, "utf8")).join("\n").slice(0, MAX_REPORT_BYTES)) : null;
    if (text !== null) {
      const reportDigest = opts.store.putBlob(text);
      artifacts.push({ kind: "report", uri: `blob:${reportDigest}`, digest: reportDigest, media_type: REPORT_MEDIA_TYPE[format] ?? LOG_MEDIA_TYPE });
    }
    tests = testReportFrom(format, text);
  }
  const summary = { exit_code: run.exitCode, timed_out: run.timedOut, duration_ms: Date.now() - started, output_tail: output.slice(-OUTPUT_TAIL_CHARS), ...(tests ? { tests } : {}), ...(run.steps ? { steps: run.steps } : {}), ...diagnosticsOf(run), ...startedServices };
  // A step that prepares the machine failed: nothing after it says anything about the change (ADR-066 D9).
  if (run.setupFailed) return { outcome: "INCONCLUSIVE", summary: { ...summary, reason: ENVIRONMENT_UNAVAILABLE, detail: `the setup step "${run.setupFailed}" failed, so the check's other steps did not run` }, artifacts };
  // A command cut off at the limit ran but did not decide.
  const outcome = run.timedOut || run.exitCode === null ? "INCONCLUSIVE" : run.exitCode === 0 ? "PASS" : "FAIL";
  // A command not found that is one of the check's own tools, still not installed where it runs, is the machine's to fix, not the change's (AC3).
  const notInstalled = run.exitCode === COMMAND_NOT_FOUND_EXIT ? await missingTools(toolsOf(command), opts.worktree, opts.env ?? process.env, opts.exec) : [];
  if (notInstalled.length > 0) return { outcome: "INCONCLUSIVE", summary: { ...summary, reason: ENVIRONMENT_UNAVAILABLE, detail: `not installed where the check runs: ${notInstalled.join(", ")}`, missing_tools: notInstalled }, artifacts };
  // The toolchain here is older or newer than the project pins (a go.mod's go, a package's engines): the machine's to fix, never the change's (ADR-095).
  const mismatch = outcome === "FAIL" ? toolchainMismatch(output) : null;
  if (mismatch) return { outcome: "INCONCLUSIVE", summary: { ...summary, reason: ENVIRONMENT_UNAVAILABLE, detail: `the toolchain where the check runs is not the version the project needs: ${mismatch.slice(0, MISMATCH_LINE_MAX)}` }, artifacts };
  // A check that failed while a need it declares went away failed for the machine, not the change.
  const gone = outcome === "FAIL" ? await unmetNeeds(opts, needs) : [];
  if (gone.length > 0) return { outcome: "INCONCLUSIVE", summary: { ...summary, reason: ENVIRONMENT_UNAVAILABLE, detail: `not reachable after the check failed: ${needsText(gone)}`, unmet: gone.map(needRef) }, artifacts };
  return { outcome, summary, artifacts };
}

/** A check's run: its combined output and exit, and, for a check of steps, each step's result. */
export type CheckRun = ShellRun & { readonly steps: readonly StepResult[] | undefined; readonly setupFailed: string | undefined; readonly stepOutputs?: Readonly<Record<string, string>> };

/** A diagnostic found in a failing step's output (or the whole output of a one-script check). */
export interface StepDiagnostic extends Diagnostic {
  readonly step: string | null;
}

/** The errors a failing check printed, by step (ADR-066 D10): only failing, non-setup steps are read. */
export function checkDiagnostics(run: CheckRun): StepDiagnostic[] {
  if (!run.steps) return run.exitCode === 0 ? [] : parseDiagnostics(run.output).map((d) => ({ step: null, ...d }));
  return run.steps.filter((s) => s.outcome === "FAIL" && !s.setup).flatMap((s) => parseDiagnostics(run.stepOutputs?.[s.name] ?? "").map((d) => ({ step: s.name, ...d })));
}

/** Runs a check as it is declared: its one script, or its steps (ADR-066 D9), with its own environment over `env`. */
export async function runCheck(check: ProjectCheck, worktree: string, timeoutMs: number, env: NodeJS.ProcessEnv, exec: GateExec = runShell, pointAt: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv = (e) => e): Promise<CheckRun> {
  // The check's own environment, pointed at the services started for it.
  const withCheckEnv = pointAt({ ...env, ...(check.env ?? {}) });
  // Its CI environment and the secrets it declares reach it in a sandbox too; nothing else of this process's environment does.
  const names = [...new Set([...Object.keys(check.env ?? {}), ...(check.secrets ?? [])])];
  // On this machine the project's Python goes into a virtual environment, never the machine's own.
  const prepared: (script: string) => string = exec === runShell ? (script) => inHostVenv(script, hostVenvDir(worktree)) : (script) => script;
  if (check.steps) return runSteps(check.steps, worktree, timeoutMs, withCheckEnv, exec, names, prepared);
  return { ...(await exec(prepared(check.run), worktree, timeoutMs, withCheckEnv, undefined, undefined, names)), steps: undefined, setupFailed: undefined };
}

// Diagnostics kept in a record's summary: enough to compare, bounded for the evidence store.
const MAX_RECORDED_DIAGNOSTICS = 500;

/** The summary field for a failing check's diagnostics, redacted; empty when there are none. */
function diagnosticsOf(run: CheckRun): { diagnostics?: StepDiagnostic[] } {
  const found = checkDiagnostics(run).slice(0, MAX_RECORDED_DIAGNOSTICS).map((d) => ({ step: d.step, file: redactText(d.file), code: d.code, message: redactText(d.message) }));
  return found.length > 0 ? { diagnostics: found } : {};
}

/** One step's result as evidence records it. */
export interface StepResult {
  readonly name: string;
  readonly outcome: "PASS" | "FAIL" | "INCONCLUSIVE" | "NOT_RUN";
  readonly exit_code: number | null;
  readonly setup?: boolean;
}

/**
 * Runs a check's steps in order against one deadline (ADR-066 D9): each in
 * its folder with the check's environment, every one even when an earlier
 * one failed, except that a setup step that fails, or running out of time,
 * leaves the rest NOT_RUN. The check's exit is the first failing step's.
 */
async function runSteps(steps: readonly CheckStep[], worktree: string, timeoutMs: number, env: NodeJS.ProcessEnv, exec: GateExec, names: readonly string[], prepared: (script: string) => string): Promise<CheckRun> {
  const deadline = Date.now() + timeoutMs;
  const results: StepResult[] = [];
  const outputs: string[] = [];
  const stepOutputs: Record<string, string> = {};
  let exitCode: number | null = 0;
  let timedOut = false;
  let setupFailed: string | undefined;
  for (const step of steps) {
    const left = deadline - Date.now();
    if (setupFailed !== undefined || timedOut || left <= 0) {
      results.push({ name: step.name, outcome: "NOT_RUN", exit_code: null, ...(step.setup ? { setup: true } : {}) });
      continue;
    }
    // As the CI runs a step (bash -e): its first failing line fails it.
    const r = await exec(`set -e\n${prepared(step.run)}`, step.dir ? resolve(worktree, step.dir) : worktree, left, env, undefined, undefined, names);
    outputs.push(`### ${step.name}\n${r.output}`);
    stepOutputs[step.name] = r.output;
    const outcome = r.timedOut || r.exitCode === null ? "INCONCLUSIVE" : r.exitCode === 0 ? "PASS" : "FAIL";
    results.push({ name: step.name, outcome, exit_code: r.exitCode, ...(step.setup ? { setup: true } : {}) });
    if (r.timedOut) timedOut = true;
    if (outcome !== "PASS" && step.setup) setupFailed = step.name;
    if (outcome !== "PASS" && exitCode === 0) exitCode = r.exitCode;
  }
  return { exitCode, timedOut, output: outputs.join("\n"), steps: results, setupFailed, stepOutputs };
}

/** `s` as one word of a shell line. */
export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

export interface ShellRun {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

// How long after a command is ended its process group is signalled once more, for a child that escaped the first.
const KILL_SWEEP_MS = 200;

// Its own process group, so a timeout ends the command's children (a test runner's workers) too.
export function runShell(command: string, cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv, onOutput?: (chunk: string) => void, signal?: AbortSignal): Promise<ShellRun> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let timedOut = false;
    const child = spawn("bash", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const collect = (chunk: Buffer) => {
      onOutput?.(chunk.toString("utf8"));
      if (size >= MAX_OUTPUT_BYTES) return;
      chunks.push(chunk.subarray(0, MAX_OUTPUT_BYTES - size));
      size += chunk.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const end = (): void => {
      timedOut = true;
      const pid = child.pid;
      if (pid === undefined) return;
      process.kill(-pid, "SIGKILL");
      // A child forked while the group was being killed can escape the first signal and hold the pipes open; a second
      // sweep takes it, so a command that was ended is returned at once and not when its stray child exits.
      setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The group is gone: the first signal took everything, which is the usual case.
        }
      }, KILL_SWEEP_MS).unref();
    };
    const timer = setTimeout(end, timeoutMs);
    if (signal?.aborted) end();
    signal?.addEventListener("abort", end, { once: true });
    const finish = (exitCode: number | null, extra = "") => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      resolve({ exitCode, timedOut, output: Buffer.concat(chunks).toString("utf8") + extra });
    };
    child.on("error", (err) => finish(null, `\n${err.message}`));
    child.on("close", (code) => finish(code));
  });
}
