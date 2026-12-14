// Adapter gates (FR-VERIFY-01, FR-REVIEW-01 "gate adapters terafactory runs when
// policy requires a check CI lacks", design.md §9.2). A required gate named
// `security.sast`, `security.secrets`, `security.deps` or `test.e2e` runs the
// adapter `agentic.config.yaml` selects for it on the unit's worktree and
// leaves one evidence record. The adapter choice and the severity bar come
// from the trusted policy, never the branch under test. Contract and load
// tests need a running service, so their gates record NOT_RUN here. The
// `review.findings` gate runs the policy's model reviewer: its findings are
// evidence at `certify.review.block_at`; its verdict is never read.

import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AdapterError, callAdapter, type AdapterCategory } from "../adapters/loader.ts";
import type { TrustedPolicy } from "../certify/policy-ref.ts";
import { redactText } from "../harness/redaction.ts";
import { terafactoryVersion } from "../runtime/version.ts";
import type { EvidenceRecord } from "../types/generated/evidence-record.ts";
import { currentEnvironment, environmentFingerprint } from "./binding.ts";
import type { CommandGateOptions } from "./command-gate.ts";
import { runGate, type GateRunResult } from "./gate.ts";
import { findingLine, readFindingsReport } from "./security-findings.ts";
import { accountEnv } from "./tool-accounts.ts";
import { changedSince, judgeAgainstBase, renamesSince, scanBase, type Judged } from "./security-baseline.ts";

// Files that tell a scanner what to skip, read from the tree it scans: policy, changed on the default branch by a person,
// never inside a ticket. ESLint's and Bandit's own configuration are not read: terafactory's scan runs with its own.
const SCANNER_POLICY = /(^|\/)(\.gitleaks\.toml|\.gitleaksignore|\.trivyignore(\.yaml)?|trivy\.ya?ml|\.semgrepignore|\.snyk|sonar-project\.properties)$/;

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

interface GateSpec {
  readonly category: AdapterCategory;
  /** The implementation the trusted policy selects for this gate. */
  readonly impl: (config: TrustedPolicy["config"]) => string;
  readonly fn: string;
  readonly kind: "scan" | "e2e" | "service" | "review";
}

const SPECS: Readonly<Record<string, GateSpec>> = {
  "security.sast": { category: "security", impl: (c) => c.security.sast, fn: "tera_security_sast_scan", kind: "scan" },
  "security.secrets": { category: "security", impl: (c) => c.security.secrets, fn: "tera_security_secrets_scan", kind: "scan" },
  "security.deps": { category: "security", impl: (c) => c.security.deps, fn: "tera_security_deps_scan", kind: "scan" },
  "test.e2e": { category: "test", impl: (c) => c.test.e2e, fn: "tera_test_e2e_run", kind: "e2e" },
  "test.contract": { category: "test", impl: (c) => c.test.contract, fn: "tera_test_contract_run", kind: "service" },
  "perf.load": { category: "perf", impl: (c) => c.perf.provider, fn: "tera_perf_smoke_run", kind: "service" },
  "review.findings": { category: "review", impl: (c) => c.certify.review?.reviewer ?? "none", fn: "tera_review_run", kind: "review" },
};

// A report beyond this size is not stored or parsed; no real scan of one change produces it.
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
// Findings named in the agent's feedback; the full list is in the stored report.
const FEEDBACK_FINDINGS = 10;
const REPORT_MEDIA_TYPE = "application/json";

/** The required gates this producer owns, in policy order. */
export function adapterGateIds(policy: TrustedPolicy): readonly string[] {
  return policy.config.certify.required_gates.filter((id) => id in SPECS);
}

// The program each shipped implementation runs, for `terafactory doctor` to look for on PATH.
export const ADAPTER_TOOLS: Readonly<Record<string, string>> = { terafactory: "opengrep", semgrep: "semgrep", snyk: "snyk", sonar: "sonar-scanner", gitleaks: "gitleaks", trivy: "trivy", playwright: "npx" };

/** The tool a required adapter gate needs on this machine, for `terafactory doctor`; null when the gate needs none. */
export function adapterGateTool(policy: TrustedPolicy["config"], gateId: string): { readonly impl: string; readonly kind: GateSpec["kind"] } | null {
  const spec = SPECS[gateId];
  return spec ? { impl: spec.impl(policy), kind: spec.kind } : null;
}

type Parsed = { ok?: boolean; reason?: string; tool?: string; install?: string; findings_count?: number; severity_counts?: Partial<Record<Severity, number>>; passed?: number; failed?: number; skipped?: number; db?: ScannerDb; versions?: Record<string, string> };

/** The vulnerability database a scan read: when it was made, and whether this scan's update of it failed. */
interface ScannerDb { readonly updated_at?: string | null; readonly downloaded_at?: string | null; readonly update_failed?: boolean }

const HOUR_MS = 3_600_000;

/** Why a scan's database cannot be trusted, or null: missing, or older than the policy's limit. */
export function staleDb(db: ScannerDb | undefined, maxAgeHours: number, now: Date = new Date()): string | null {
  if (!db) return null;
  const made = db.updated_at ? Date.parse(db.updated_at) : NaN;
  if (Number.isNaN(made)) return "the scanner has no vulnerability database";
  const hours = Math.floor((now.getTime() - made) / HOUR_MS);
  return hours > maxAgeHours ? `the vulnerability database is ${hours} hours old, past the ${maxAgeHours} the policy allows${db.update_failed ? ", and updating it failed" : ""}` : null;
}

/** How many findings there are at each severity. */
function severityCounts(findings: readonly { readonly severity: Severity }[]): Record<Severity, number> {
  return Object.fromEntries(SEVERITIES.map((sv) => [sv, findings.filter((f) => f.severity === sv).length])) as Record<Severity, number>;
}

/** Findings at or above `failAt`, from the adapter's severity counts. */
export function findingsAtOrAbove(counts: Partial<Record<Severity, number>> | undefined, failAt: Severity): number {
  return SEVERITIES.slice(0, SEVERITIES.indexOf(failAt) + 1).reduce((n, s) => n + (counts?.[s] ?? 0), 0);
}

/** One line per finding the report names, redacted, for the agent's feedback: where, and which rule, never a secret's value. */
export function topFindings(tool: string | undefined, report: string): string[] {
  const scanned = readFindingsReport(report);
  // Judged against the base: only what the change introduced is the builder's to fix.
  if (scanned) return scanned.findings.filter((f) => f.introduced !== false).map(findingLine);
  try {
    const review = JSON.parse(report) as { findings?: unknown };
    if (review !== null && typeof review === "object" && !Array.isArray(review) && Array.isArray(review.findings)) {
      return (review.findings as { severity?: string; path?: string; line?: number | null; message?: string; reviewer?: string }[])
        .map((f) => `${f.path || "?"}:${f.line ?? "?"} ${f.severity ?? ""} ${f.reviewer ?? tool ?? ""}: ${f.message ?? ""}`.trim());
    }
  } catch {
    // A report that cannot be read names no finding here; the gate already recorded it INCONCLUSIVE.
    return [];
  }
  return [];
}

/** A scan's report is the shared findings report (ADR-117 D3), a reviewer's is its own JSON; either must parse to count. */
function reportParses(kind: GateSpec["kind"], report: string): boolean {
  if (kind === "scan") return readFindingsReport(report) !== null;
  try {
    JSON.parse(report);
    return true;
  } catch {
    return false;
  }
}

/**
 * The gate's outcome from what the adapter returned: not configured or the
 * tool missing is NOT_RUN; an adapter error or a report that is missing or
 * unreadable is INCONCLUSIVE, never a pass; a scan FAILs on any finding at or
 * above `security.fail_at`; an end-to-end, contract or load run FAILs on any
 * failed test and is INCONCLUSIVE when no test ran; a contract or load run
 * with no report is INCONCLUSIVE, never a pass.
 */
export function adapterOutcome(kind: GateSpec["kind"], parsed: Parsed | undefined, report: string | null, failAt: Severity): Pick<GateRunResult, "outcome"> & { readonly reason?: string } {
  if (!parsed) return { outcome: "INCONCLUSIVE", reason: "adapter_output_unparseable" };
  if (parsed.ok !== true) {
    if (parsed.reason === "not_configured") return { outcome: "NOT_RUN", reason: "not_configured" };
    if (parsed.reason === "tool_not_installed") return { outcome: "NOT_RUN", reason: "tool_missing" };
    // The change has no file of a language the scanner reads: nothing was checked, and policy decides what that means.
    if (parsed.reason === "no_supported_files") return { outcome: "NOT_RUN", reason: "no_supported_files" };
    return { outcome: "INCONCLUSIVE", reason: parsed.reason ?? "adapter_failed" };
  }
  // A test run is judged by its tests, never by a scanner's severity counts, which it has none of.
  if (kind === "e2e" || kind === "service") {
    if ((parsed.failed ?? 0) > 0) return { outcome: "FAIL" };
    if ((parsed.passed ?? 0) === 0) return { outcome: "INCONCLUSIVE", reason: "no_tests_ran" };
    if (kind === "service" && report === null) return { outcome: "INCONCLUSIVE", reason: "report_missing" };
    return { outcome: "PASS" };
  }
  if (report === null) return { outcome: "INCONCLUSIVE", reason: "report_missing" };
  if (!reportParses(kind, report)) return { outcome: "INCONCLUSIVE", reason: "report_unparseable" };
  return findingsAtOrAbove(parsed.severity_counts, failAt) > 0 ? { outcome: "FAIL" } : { outcome: "PASS" };
}

/**
 * Runs every required adapter gate of the trusted policy, in order, on the
 * worktree, and returns their evidence records as persisted. The report is
 * written outside the worktree so the scan never reads or commits it.
 */
export async function runAdapterGates(opts: CommandGateOptions & { readonly terafactoryRoot?: string }): Promise<readonly EvidenceRecord[]> {
  const environmentId = environmentFingerprint(currentEnvironment());
  const failAt = opts.policy.config.security.fail_at;
  const blockAt = opts.policy.config.certify.review?.block_at ?? "high";
  const records: EvidenceRecord[] = [];
  for (const gateId of adapterGateIds(opts.policy).filter((id) => !opts.only || opts.only.includes(id))) {
    const spec = SPECS[gateId]!;
    const impl = spec.impl(opts.policy.config);
    records.push(
      await runGate(
        opts.store,
        {
          ...(opts.traceId !== undefined ? { trace_id: opts.traceId } : {}),
          run_id: opts.runId,
          unit_id: opts.unitId,
          attempt_no: opts.attemptNo,
          station: opts.station ?? "builder",
          gate_id: gateId,
          required: true,
          subject: opts.subject,
          producer: { command: `${spec.category}/${impl} ${spec.fn}`, tool: { name: "terafactory", version: terafactoryVersion() }, environment_id: environmentId, policy_digest: opts.policy.digest },
          inputs: [],
          freshness_ttl_s: opts.policy.config.certify.freshness_ttl_s,
        },
        () => execute(opts, spec, impl, spec.kind === "review" ? blockAt : failAt),
      ),
    );
  }
  return records;
}

async function execute(opts: CommandGateOptions & { readonly terafactoryRoot?: string }, spec: GateSpec, impl: string, failAt: Severity): Promise<GateRunResult> {
  if (spec.kind === "service") return { outcome: "NOT_RUN", summary: { reason: "needs_running_service", detail: `${spec.fn} tests a running service; it runs after deploy, not on a unit's commit` } };
  if (impl === "none") return { outcome: "NOT_RUN", summary: { reason: "not_configured", detail: `${spec.category} has no implementation selected for this gate in the trusted policy` } };
  // A change that edits what a scanner skips cannot be scanned by its own rules.
  const policyFiles = spec.kind === "scan" && opts.subject.base ? changedSince(opts.worktree, opts.subject.base).filter((f) => SCANNER_POLICY.test(f)) : [];
  if (policyFiles.length > 0) {
    return { outcome: "FAIL", summary: { tool: impl, reason: "scanner_policy_changed", files: policyFiles, output_tail: redactText(`The change edits ${policyFiles.join(", ")}, which decides what a scanner skips. Put it back as it is on the base: a scanner's policy is changed on the default branch by a person, never in a ticket.`) } };
  }
  const out = mkdtempSync(join(tmpdir(), "tera-adapter-gate-"));
  try {
    const reportPath = join(out, "report.json");
    // A scanner on an account runs on the client's own, else the platform's (ADR-117 D4); its credentials reach only its own call.
    const base = opts.env ?? process.env;
    const account = accountEnv(impl, opts.secrets ?? (() => ({})), base);
    // The project's licence policy reaches the dependency scan alone.
    const licences = spec.fn === "tera_security_deps_scan" && opts.policy.config.security.allowed_licences.length > 0 ? { TERA_ALLOWED_LICENCES: opts.policy.config.security.allowed_licences.join(",") } : {};
    let call;
    try {
      call = await callAdapter({
        category: spec.category, impl, fn: spec.fn, args: [opts.worktree, reportPath], repoRoot: opts.worktree, timeoutMs: opts.timeoutMs,
        ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}),
        // The reviewer program comes from the trusted policy, never the branch under review.
        ...(spec.kind === "review" ? { env: { ...base, TERA_REVIEW_BASE: opts.subject.base ?? "", ...(opts.policy.config.certify.review?.command ? { TERA_REVIEW_COMMAND: opts.policy.config.certify.review.command } : {}) } } : { env: { ...base, ...account.env, ...licences } }),
      });
    } catch (err) {
      if (!(err instanceof AdapterError)) throw err;
      return { outcome: "INCONCLUSIVE", summary: { reason: "adapter_error", detail: redactText(err.message) } };
    }
    const parsed = call.parsed as Parsed | undefined;
    let report = existsSync(reportPath) && statSync(reportPath).size <= MAX_REPORT_BYTES ? redactText(readFileSync(reportPath, "utf8")) : null;
    // A scan is judged on what the change introduced (ADR-117 D6): the base, scanned the same way, holds the rest.
    let judged: Judged | null = null;
    let baseFailed: string | null = null;
    const changeReport = spec.kind === "scan" && parsed?.ok === true && report !== null ? readFindingsReport(report) : null;
    if (changeReport && opts.subject.base) {
      const scannedBase = await scanBase({ worktree: opts.worktree, base: opts.subject.base, category: spec.category, impl, fn: spec.fn, env: { ...base, ...account.env, ...licences }, timeoutMs: opts.timeoutMs, ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}) });
      if ("failed" in scannedBase) baseFailed = scannedBase.failed;
      else {
        judged = judgeAgainstBase(changeReport, scannedBase.report, renamesSince(opts.worktree, opts.subject.base));
        report = redactText(JSON.stringify({ schema_version: 1, tools: changeReport.tools, not_run: changeReport.not_run, ...(changeReport.versions ? { versions: changeReport.versions } : {}), base: opts.subject.base, findings: judged.findings }, null, 1));
      }
    }
    // A finding an Engineering Lead let stand is recorded, never counted; its fingerprint holds only while its code does.
    const excepted = new Map(opts.policy.config.security.exceptions.map((e) => [e.fingerprint, e]));
    if (judged && excepted.size > 0) {
      judged = { ...judged, findings: judged.findings.map((f) => (f.introduced && excepted.has(f.fingerprint) ? { ...f, introduced: false, excepted: true } : f)) };
      report = redactText(JSON.stringify({ schema_version: 1, tools: changeReport!.tools, not_run: changeReport!.not_run, ...(changeReport!.versions ? { versions: changeReport!.versions } : {}), base: opts.subject.base, findings: judged.findings }, null, 1));
    }
    const standing = judged ? judged.findings.filter((f) => f.excepted).map((f) => excepted.get(f.fingerprint)!) : [];
    const counts = judged ? severityCounts(judged.findings.filter((f) => f.introduced)) : parsed?.severity_counts;
    const stale = parsed?.ok === true ? staleDb(parsed.db, opts.policy.config.security.db_max_age_hours) : null;
    const decided = stale !== null ? { outcome: "INCONCLUSIVE" as const, reason: "scanner_db_stale" } : baseFailed !== null ? { outcome: "INCONCLUSIVE" as const, reason: "base_not_scanned" } : adapterOutcome(spec.kind, judged && counts ? { ...parsed, severity_counts: counts } : parsed, report, failAt);
    const artifacts: GateRunResult["artifacts"] = [];
    if (report !== null) {
      const digest = opts.store.putBlob(report);
      artifacts.push({ kind: "report", uri: `blob:${digest}`, digest, media_type: REPORT_MEDIA_TYPE });
    }
    const scanLike = spec.kind === "scan" || spec.kind === "review";
    const findings = decided.outcome === "FAIL" && scanLike && report !== null ? topFindings(parsed?.tool, report) : [];
    const tail = decided.outcome === "FAIL"
      ? [scanLike
        ? `${parsed?.tool ?? impl} found ${findingsAtOrAbove(counts, failAt)} ${judged ? "new " : ""}finding(s) at or above ${failAt} (critical ${counts?.critical ?? 0}, high ${counts?.high ?? 0}, medium ${counts?.medium ?? 0}, low ${counts?.low ?? 0})${judged && judged.preexisting > 0 ? `; ${judged.preexisting} more were already on the base and are not this change's` : ""}.`
        : `${parsed?.tool ?? impl}: ${parsed?.failed ?? 0} failed, ${parsed?.passed ?? 0} passed.`, ...findings.slice(0, FEEDBACK_FINDINGS)].join("\n")
      : "";
    const summary = {
      tool: parsed?.tool ?? impl,
      // Each scanner's version as it reported it, so the record names what judged the change.
      ...(parsed?.versions ? { versions: parsed.versions } : {}),
      ...(account.owner !== "none" ? { account: account.owner } : {}),
      ...(decided.reason ? { reason: decided.reason } : {}),
      ...(parsed?.install ? { install: parsed.install } : {}),
      ...(scanLike ? { findings_count: parsed?.findings_count ?? 0, severity_counts: counts ?? {}, fail_at: failAt } : { passed: parsed?.passed ?? 0, failed: parsed?.failed ?? 0 }),
      ...(judged ? { base: opts.subject.base, introduced: judged.findings.filter((f) => f.introduced).length, preexisting: judged.preexisting, fixed: judged.fixed } : {}),
      ...(standing.length > 0 ? { excepted: standing.map((e) => ({ fingerprint: e.fingerprint, rule: e.rule, file: e.file, by: e.by, reason: e.reason })) } : {}),
      ...(stale !== null ? { detail: stale } : baseFailed !== null ? { detail: redactText(baseFailed) } : {}),
      ...(parsed?.db ? { db: parsed.db } : {}),
      ...(tail ? { output_tail: redactText(tail) } : {}),
    };
    return { outcome: decided.outcome, summary, ...(artifacts.length > 0 ? { artifacts } : {}) };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
