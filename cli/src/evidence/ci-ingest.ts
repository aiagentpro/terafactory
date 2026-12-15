// CI check-run ingester (W2-CERT-004, FR-VERIFY-01). The
// repository's own CI is the primary evidence source: each completed check
// run on the exact revision becomes one evidence record carrying the host's
// conclusion (mapped to the gate outcome vocabulary), its log URI and the
// digest of the fetched log. A gate whose CI job uploads its per-test report
// as an artifact (certify.ci_reports) also carries that report, so a
// criterion's named test is judged from it as from a local check's
// (ADR-066 D7).

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import type { GateOutcome } from "../types/generated/vocabulary.ts";
import { callAdapter, type AdapterCallResult } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import { canonicalDigest } from "../runtime/canonical-json.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import type { EvidenceStore } from "./store.ts";
import type { CiReport } from "../config/config-loader.ts";
import { testReportFrom, type TestReport } from "./test-results.ts";

// A test report larger than this is not one a gate reads (command-gate.ts keeps the same bound).
const MAX_REPORT_BYTES = 1024 * 1024;
const REPORT_MEDIA_TYPE: Readonly<Record<CiReport["format"], string>> = { "junit-xml": "application/xml", tap: "text/plain; charset=utf-8", "go-test": "text/plain; charset=utf-8", "json-test-reporter": "application/json" };

/** One check run exactly as `tera_git_commit_check_runs` reports it (factory/adapters/git/CONTRACT.md). */
export interface HostCheckRun {
  readonly id: number;
  readonly name: string;
  readonly head_sha: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly details_url: string | null;
  readonly html_url: string | null;
  readonly app: string | null;
  readonly output?: { readonly title: string | null; readonly summary: string | null; readonly text: string | null };
}

/**
 * Host conclusion → gate outcome. Only `success` is PASS. `neutral` and
 * `skipped` satisfy a GitHub required check but assert nothing, so they can
 * never be PASS here; anything unrecognised is INCONCLUSIVE.
 */
export function mapConclusion(conclusion: string | null): GateOutcome {
  switch (conclusion) {
    case "success":
      return "PASS";
    case "failure":
      return "FAIL";
    case "skipped":
    case "action_required":
      return "NOT_RUN";
    default:
      return "INCONCLUSIVE";
  }
}

export interface IngestOptions {
  readonly repoRoot: string;
  readonly store: EvidenceStore;
  /** `project.git_host` from agentic.config.yaml. */
  readonly gitHost: string;
  readonly subject: { readonly commit: string; readonly tree: string; readonly base: string; readonly repository?: string };
  readonly runId: string;
  readonly unitId: string;
  readonly traceId?: string;
  readonly attemptNo?: number | null;
  /** Digest of the resolved policy the run operates under. */
  readonly policyDigest: string;
  /** `certify.required_gates`. */
  readonly requiredGates: readonly string[];
  /** `certify.freshness_ttl_s`. */
  readonly freshnessTtlS: number;
  /** Check runs that are not evidence, e.g. terafactory's own `terafactory/certify` result. */
  readonly ignoreNames?: readonly string[];
  /** Package root holding factory/adapters; tests point this at a fixture. */
  readonly adapterRoot?: string;
  readonly timeoutMs?: number;
  /** How long to wait before asking the host again after a read it refused; tests shorten it. */
  readonly retryDelayMs?: number;
  /** The adapter's environment (e.g. the host token); defaults to this process's. */
  readonly env?: NodeJS.ProcessEnv;
  /** `certify.ci_reports`: the gates whose CI job uploads a per-test report, and where it is. */
  readonly reports?: Readonly<Record<string, CiReport>>;
}

/** What a call to the git host needs: the ingest options' host half, shared with the retry's failure read. */
export type HostCallOptions = Pick<IngestOptions, "repoRoot" | "gitHost" | "adapterRoot" | "timeoutMs" | "env" | "traceId" | "unitId" | "retryDelayMs">;

export type SkippedCheckRun = { readonly id: number; readonly name: string; readonly reason: "not_completed" | "other_revision" };

export type IngestResult =
  | { readonly kind: "not_configured" }
  | { readonly kind: "ingested"; readonly records: readonly EvidenceRecord[]; readonly skipped: readonly SkippedCheckRun[] };

export class CiIngestError extends Error {
  constructor(
    message: string,
    readonly failure_mode: "checks_unavailable",
    readonly adapter: string,
    readonly trace_id: string | undefined,
    readonly unit_id: string,
  ) {
    super(message);
    this.name = "CiIngestError";
  }
}

const LOG_MEDIA_TYPE = "text/plain";

/**
 * Reads every check run on `subject.commit` through the git adapter and
 * writes one evidence record per completed run on that exact revision.
 * Runs still in progress or reported for another SHA are skipped (a
 * required gate without a record is NOT_RUN at certification). Log text is
 * redacted before it is stored; the record's artifact digest is of the
 * stored bytes. Returns `not_configured` for a host with no checks API.
 * Throws CiIngestError (`checks_unavailable`) when the host call fails.
 */
export async function ingestCheckRuns(opts: IngestOptions): Promise<IngestResult> {
  const listed = await hostRead(opts, "tera_git_commit_check_runs", [opts.subject.commit]);
  const body = listed.parsed as { ok?: boolean; reason?: string; check_runs?: HostCheckRun[] } | undefined;
  if (body?.ok === false && body.reason === "not_configured") return { kind: "not_configured" };
  if (body?.ok !== true || !Array.isArray(body.check_runs)) {
    throw failure(opts, `tera_git_commit_check_runs failed: ${whyRefused(listed)}`);
  }

  const records: EvidenceRecord[] = [];
  const skipped: SkippedCheckRun[] = [];
  const ordered = [...body.check_runs].sort((a, b) => a.id - b.id);
  for (const run of ordered) {
    if (opts.ignoreNames?.includes(run.name)) continue;
    if (run.head_sha !== opts.subject.commit) {
      skipped.push({ id: run.id, name: run.name, reason: "other_revision" });
      continue;
    }
    if (run.status !== "completed" || !run.completed_at) {
      skipped.push({ id: run.id, name: run.name, reason: "not_completed" });
      continue;
    }
    records.push(await ingestOne(opts, run));
  }
  return { kind: "ingested", records, skipped };
}

async function ingestOne(opts: IngestOptions, run: HostCheckRun): Promise<EvidenceRecord> {
  const log = redactText((await fetchLog(opts, run)).log);
  const digest = opts.store.putBlob(log);
  const uri = run.details_url ?? run.html_url ?? `check-run:${run.id}`;
  const reportOf = opts.reports && Object.hasOwn(opts.reports, run.name) ? opts.reports[run.name] : undefined;
  const report = reportOf ? await fetchReport(opts, run, reportOf) : undefined;
  const gate = gateOf(run.name, opts.requiredGates);
  return opts.store.write({
    ...(opts.traceId ? { trace_id: opts.traceId } : {}),
    run_id: opts.runId,
    unit_id: opts.unitId,
    attempt_no: opts.attemptNo ?? null,
    gate_id: gate,
    required: opts.requiredGates.includes(gate),
    outcome: mapConclusion(run.conclusion),
    subject: opts.subject,
    producer: {
      command: `tera_git_commit_check_runs ${opts.subject.commit}`,
      tool: { name: `terafactory/ci-ingest:${opts.gitHost}`, version: terafactoryVersion() },
      // The check ran on the host's runner; what we can bind is which host and app produced it.
      environment_id: canonicalDigest({ git_host: opts.gitHost, app: run.app }),
      policy_digest: opts.policyDigest,
    },
    // The host's own report of the run is the input: any change to it is a different record.
    inputs: [{ path_or_uri: `check-run:${run.id}`, digest: canonicalDigest(run) }],
    started_at: run.started_at ?? run.completed_at!,
    finished_at: run.completed_at!,
    freshness_ttl_s: opts.freshnessTtlS,
    artifacts: [{ kind: "log", uri, digest, media_type: LOG_MEDIA_TYPE }, ...(report?.artifact ? [report.artifact] : [])],
    summary: { check_run_id: run.id, check_name: run.name, status: run.status, conclusion: run.conclusion, app: run.app, html_url: run.html_url, ...(report ? { tests: report.tests } : {}) },
  });
}

/**
 * The gate a check run answers for: its own name, or the required gate whose
 * reusable workflow ran it ("caller / inner" answers for "caller", ADR-097).
 */
export function gateOf(name: string, requiredGates: readonly string[]): string {
  if (requiredGates.includes(name)) return name;
  return requiredGates.find((g) => name.startsWith(`${g} / `)) ?? name;
}

/** The CI job's per-test report, read from the artifact it uploaded; a report that is not there reads as missing, never as passing. */
async function fetchReport(opts: IngestOptions, run: HostCheckRun, where: CiReport): Promise<{ readonly tests: TestReport; readonly artifact?: { kind: "report"; uri: string; digest: string; media_type: string } }> {
  const { tests, text } = await readReport(opts, run, where);
  if (text === null) return { tests };
  const reportDigest = opts.store.putBlob(text);
  return { tests, artifact: { kind: "report", uri: `blob:${reportDigest}`, digest: reportDigest, media_type: REPORT_MEDIA_TYPE[where.format] } };
}

/** The report's text and what it parses to, redacted; null text when the job uploaded none. */
async function readReport(opts: HostCallOptions, run: HostCheckRun, where: CiReport): Promise<{ readonly tests: TestReport; readonly text: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), "tera-ci-report-"));
  try {
    const fetched = await hostRead(opts, "tera_git_run_artifact", [run.details_url ?? "", where.artifact, dir]);
    const body = fetched.parsed as { ok?: boolean; available?: boolean; reason?: string } | undefined;
    if (body?.ok !== true) throw failure(opts, `tera_git_run_artifact ${where.artifact} failed: ${whyRefused(fetched)}`);
    const path = join(dir, where.file);
    const text = body.available === true && existsSync(path) && statSync(path).size <= MAX_REPORT_BYTES ? redactText(readFileSync(path, "utf8")) : null;
    return { tests: testReportFrom(where.format, text), text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One failed check run as the next attempt is told of it: the end of its log, and the tests its report says failed. */
export interface FailedRun {
  readonly name: string;
  readonly link: string | null;
  /** The end of the failed step's output, or of the run's log when the host cannot tell the step apart, redacted; empty when the host served none. */
  readonly log_tail: string;
  /** The failing tests the run's per-test report names, "suite › name"; empty without a report. */
  readonly failed_tests: readonly string[];
  /**
   * Why nothing of the change ran, in the host's or the runner's own words: a job it never started (an account's billing
   * or spending limit), a runner that failed under the job, or a run the host served nothing for. No change can make it pass (ADR-097).
   */
  readonly not_started?: string;
}

// A job the host refused to start, in its own words: nothing in the change ran, so nothing in it failed.
const NOT_STARTED = /\b(?:job was not started|was not started because|spending limit|recent account payments|billing)\b/i;
// A runner that failed under the job, in the runner's own words: the machine went, not the change (QA 2026-10-16).
const RUNNER_FAULT = /(?:runner has received a shutdown signal|lost communication with the server|hosted runner encountered an error|runner .{0,40}did not connect|The self-hosted runner: .{0,80} lost)/i;

// Enough of a log for the failing assertion and its stack; the whole log is evidence, not prompt.
const FAILURE_TAIL_CHARS = 4_000;
// Failing tests named in the retry; a suite with more failures is summarised.
export const FAILED_TESTS_MAX = 25;

/**
 * What failed on the commit's named check runs, for the next attempt's
 * prompt: the end of each run's log and, when `certify.ci_reports`
 * names the run, its failing tests by name. Nothing here is evidence; a run
 * the host cannot describe is returned with what could be read, never thrown,
 * so a retry is never blocked by the host.
 */
export async function describeFailedRuns(opts: HostCallOptions & { readonly commit: string; readonly names: readonly string[]; readonly reports?: Readonly<Record<string, CiReport>> }): Promise<FailedRun[]> {
  let runs: HostCheckRun[] = [];
  try {
    const listed = await git(opts, "tera_git_commit_check_runs", [opts.commit]);
    const body = listed.parsed as { ok?: boolean; check_runs?: HostCheckRun[] } | undefined;
    if (body?.ok === true && Array.isArray(body.check_runs)) runs = body.check_runs;
  } catch {
    // The host did not answer: the retry carries the names alone.
  }
  const out: FailedRun[] = [];
  for (const name of opts.names) {
    const run = runs.filter((r) => r.name === name && r.head_sha === opts.commit && r.status === "completed").sort((a, b) => b.id - a.id)[0];
    if (!run) {
      out.push({ name, link: null, log_tail: "", failed_tests: [] });
      continue;
    }
    let tail = "";
    let log = "";
    let served = false;
    try {
      // The failed step's own output when the host can tell it apart; a job's log ends with its teardown.
      const fetched = await fetchLog(opts, run, true);
      log = fetched.log;
      served = true;
      tail = logTail(redactText(fetched.failure ?? fetched.log));
    } catch {
      // No log for this run: the tests and the link still say what failed.
    }
    // No log at all: the host's own notes on the run say why, and whether it ever started the job (ADR-097).
    let notStarted = RUNNER_FAULT.exec(log)?.[0];
    if (tail === "") {
      const notes = await runAnnotations(opts, run.id);
      tail = logTail(redactText(notes.join("\n")));
      notStarted = notes.find((n) => NOT_STARTED.test(n) || RUNNER_FAULT.test(n));
      // The host answered and has nothing for the run, no log, no step, no note: nothing it shows of the change ran.
      if (served && notes.length === 0) notStarted = `the host shows no log, step or note for the ${run.conclusion ?? "failed"} run`;
    }
    let failed: string[] = [];
    const where = opts.reports && Object.hasOwn(opts.reports, name) ? opts.reports[name] : undefined;
    if (where) {
      try {
        const { tests } = await readReport(opts, run, where);
        if (tests.status === "parsed") failed = tests.results.filter((t) => t.outcome === "FAIL").map((t) => (t.suite ? `${t.suite} › ${t.name}` : t.name));
      } catch {
        // No report this time: the log tail still says what failed.
      }
    }
    out.push({ name, link: run.html_url ?? run.details_url, log_tail: tail, failed_tests: failed, ...(notStarted ? { not_started: redactText(notStarted) } : {}) });
  }
  return out;
}

/** The host's notes on a check run, or none when it cannot say (an adapter without them, a refused call). */
async function runAnnotations(opts: HostCallOptions, id: number): Promise<string[]> {
  try {
    const r = await git(opts, "tera_git_check_run_annotations", [String(id)]);
    const body = r.parsed as { ok?: boolean; annotations?: { message?: unknown }[] } | undefined;
    return body?.ok === true && Array.isArray(body.annotations) ? body.annotations.map((a) => (typeof a.message === "string" ? a.message.trim() : "")).filter(Boolean) : [];
  } catch {
    // The host did not answer: the failure is told by its name and link alone.
    return [];
  }
}

/** The last FAILURE_TAIL_CHARS of a log, starting at a line, with blank trailing lines dropped. */
function logTail(log: string): string {
  const trimmed = log.trimEnd();
  if (trimmed.length <= FAILURE_TAIL_CHARS) return trimmed;
  const cut = trimmed.slice(-FAILURE_TAIL_CHARS);
  const nl = cut.indexOf("\n");
  return nl >= 0 ? cut.slice(nl + 1) : cut;
}

// The host serves logs only for some runs (GitHub: Actions jobs); otherwise the run's own output is its log.
async function fetchLog(opts: HostCallOptions, run: HostCheckRun, withFailure = false): Promise<{ readonly log: string; readonly failure: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), "tera-ci-log-"));
  try {
    const path = join(dir, "log.txt");
    const failurePath = join(dir, "failure.txt");
    const fetched = await hostRead(opts, "tera_git_check_run_log", [String(run.id), path, ...(withFailure ? [failurePath] : [])]);
    const body = fetched.parsed as { ok?: boolean; available?: boolean; failure?: boolean; reason?: string } | undefined;
    if (body?.ok !== true) {
      throw failure(opts, `tera_git_check_run_log ${run.id} failed: ${whyRefused(fetched)}`);
    }
    if (body.available === true) {
      const failed = withFailure && body.failure === true && existsSync(failurePath) ? readFileSync(failurePath, "utf8") : "";
      return { log: readFileSync(path, "utf8"), failure: failed.trim() === "" ? null : failed };
    }
    const o = run.output;
    return { log: [o?.title, o?.summary, o?.text].filter((part): part is string => typeof part === "string" && part !== "").join("\n\n"), failure: null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A read the git host refused is asked again before the unit stops: a run that just finished can fail to serve its artifact or log for a moment.
const HOST_READ_ATTEMPTS = 3;
// Long enough for a brief failure of the host to pass; three tries stay well inside the wait for checks.
const HOST_RETRY_MS = 5_000;
// The host's own words on a refusal, cut to what a halt record carries.
const REFUSAL_CHARS = 500;

/** `fn` against the host, asked up to HOST_READ_ATTEMPTS times while it refuses; an answer that it is not configured is final. */
async function hostRead(opts: HostCallOptions, fn: string, args: readonly string[]): Promise<AdapterCallResult> {
  let last: AdapterCallResult | undefined;
  let thrown: unknown;
  for (let attempt = 1; attempt <= HOST_READ_ATTEMPTS; attempt++) {
    try {
      last = await git(opts, fn, args);
      thrown = undefined;
      const body = last.parsed as { ok?: boolean; reason?: string } | undefined;
      if (body?.ok === true || body?.reason === "not_configured") return last;
    } catch (err) {
      thrown = err;
    }
    if (attempt < HOST_READ_ATTEMPTS) await new Promise((done) => setTimeout(done, opts.retryDelayMs ?? HOST_RETRY_MS));
  }
  if (thrown !== undefined || !last) throw thrown;
  return last;
}

/** Why the host refused, in its own words as the adapter passed them on, redacted. */
function whyRefused(result: AdapterCallResult): string {
  const body = result.parsed as { reason?: string; detail?: string } | undefined;
  const words = [body?.reason, body?.detail].filter((w): w is string => typeof w === "string" && w.trim() !== "").join(": ");
  return redactText(words || result.stderr).trim().slice(0, REFUSAL_CHARS);
}

function git(opts: HostCallOptions, fn: string, args: readonly string[]): Promise<AdapterCallResult> {
  return callAdapter({
    category: "git",
    impl: opts.gitHost,
    fn,
    args,
    repoRoot: opts.repoRoot,
    ...(opts.adapterRoot ? { terafactoryRoot: opts.adapterRoot } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    env: { ...(opts.env ?? process.env), ...(opts.traceId ? { TERA_TRACE_ID: opts.traceId } : {}) },
  });
}

function failure(opts: HostCallOptions, message: string): CiIngestError {
  return new CiIngestError(message, "checks_unavailable", `git/${opts.gitHost}`, opts.traceId, opts.unitId);
}
