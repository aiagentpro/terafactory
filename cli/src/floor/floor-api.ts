// Read routes for the floor's shell and its policy view (W6-FLOOR-003,
// design.md §13.7). Each is authorized from the same recorded facts as the
// board (§13.3) and sends only what the viewer's roles may read; the policy
// document is a sensitive read, audited before it leaves (§13.4).

import type { RoutingConfig } from "../config/config-loader.ts";
import { readLine, type LineState, type LineStatus } from "../loop/line.ts";
import { anyRoleGrants, type Subject } from "./authz.ts";
import { gitSummary, runGit, tryGit, type GitSummary } from "./git.ts";
import type { Identity } from "./auth.ts";
import type { FactoryState } from "../types/generated/factory-state.ts";
import type { Certificate } from "../types/generated/certificate.ts";
import type { VerifyResult } from "../certify/sign.ts";

/** What the floor knows about the project it serves, read from config and WORKFLOW.md by `terafactory floor`. */
/** Why the host holds the next ticket: too little memory free, or its CPUs busy. */
export type HostHold = "memory" | "load";

export interface FloorContext {
  readonly project: { readonly name: string; readonly defaultBranch: string; readonly trackers: readonly string[] };
  /** `sha256:` of WORKFLOW.md as it is now, or null without one. */
  readonly workflowDigest: () => string | null;
  /** The factory policy in force now (`factory:` in agentic.config.yaml) and its digest, as runs record it. */
  readonly policy: () => Promise<{ readonly digest: string; readonly document: Readonly<Record<string, unknown>> }>;
  /** Whether harness: auto routes this project, and the routing policy the Agents view scores with. */
  readonly routing?: () => Promise<{ readonly auto: boolean; readonly policy: RoutingConfig }>;
  /** Verifies a certificate's signatures against the trusted keyring, as `terafactory certify verify` does. */
  readonly verifyCertificate?: (certificate: Certificate) => Promise<VerifyResult>;
  /** The line as something other than a loop on this machine runs it: the platform's worker fleet. Absent, the loop's own status file is read. */
  readonly line?: () => Promise<LineReport | null>;
}

/** A project's tickets the platform's fleet holds: being worked now, and queued for a worker in the order workers take them. */
export interface FleetJobs {
  readonly running: readonly string[];
  readonly queued: readonly string[];
  /** Set while no worker takes the next one for want of the host's memory or CPU. */
  readonly held?: HostHold;
  /** Tickets the organization may start now, under its plan's limit on tickets running at once. */
  readonly free?: number;
}

/** What a line reports about itself, wherever it runs; the fleet adds its queue for a worker. */
export type LineReport = Pick<LineStatus, "state" | "next_pass_at" | "interval_ms" | "last_pass"> & { readonly jobs?: FleetJobs; /** With needs_agent: no agent's key is saved, so one is saved before an agent is chosen. */ readonly needs_key?: boolean };

/** The line for `consumerRoot`: the context's, else the loop on this machine; null when none runs. */
export async function lineNow(consumerRoot: string, context: FloorContext | undefined): Promise<LineReport | null> {
  return context?.line ? context.line() : readLine(consumerRoot);
}

/** The branch the Git view centres on: the project's default base, else the checked-out branch, else main. */
export function defaultBranchOf(consumerRoot: string, context: FloorContext | undefined): string {
  return context?.project.defaultBranch ?? tryGit(runGit, ["rev-parse", "--abbrev-ref", "HEAD"], consumerRoot)?.trim() ?? "main";
}

export interface ShellView {
  readonly project: { readonly name: string; readonly default_branch: string; readonly trackers: readonly string[] } | null;
  readonly workflow_digest: string | null;
  readonly git: GitSummary | null;
  /** Whether this floor rolls up other repositories by team (floor.projects). */
  readonly portfolio: boolean;
  /** The continuous loop, when one is running for this project. */
  readonly line: { readonly running: boolean; readonly state?: LineState; readonly next_pass_at?: string | null; readonly interval_ms?: number; readonly last_pass?: LineStatus["last_pass"]; readonly jobs?: FleetJobs; readonly needs_key?: boolean; readonly stops: number };
}

/** `stops` counts halted units over the whole floor, a number every role's sidebar shows the same; it names no unit. */
export async function shellView(consumerRoot: string, context: FloorContext | undefined, portfolio = false, stops = 0): Promise<ShellView> {
  const running = await lineNow(consumerRoot, context);
  const line: ShellView["line"] = running ? { running: true, state: running.state, next_pass_at: running.next_pass_at, interval_ms: running.interval_ms, last_pass: running.last_pass, ...(running.jobs ? { jobs: running.jobs } : {}), ...(running.needs_key ? { needs_key: true } : {}), stops } : { running: false, stops };
  if (!context) return { project: null, workflow_digest: null, git: null, portfolio, line };
  const p = context.project;
  return {
    line,
    project: { name: p.name, default_branch: p.defaultBranch, trackers: [...p.trackers] },
    workflow_digest: context.workflowDigest(),
    git: gitSummary(consumerRoot, p.defaultBranch),
    portfolio,
  };
}

/** The policy keys a `summary` grant shows: the limits a manager plans against, not the whole document. */
const SUMMARY_KEYS = ["max_attempts", "max_concurrent", "budget", "wip_limits", "auto_merge", "merge_queue"] as const;

export type PolicyView =
  | { readonly status: "not_recorded" }
  | {
    readonly status: "available";
    readonly run_id: string;
    /** The digest the run recorded at intake, and the digest of the policy as it is now. */
    readonly run_digest: string | null;
    readonly current_digest: string;
    readonly level: "full" | "summary";
    readonly document: Readonly<Record<string, unknown>>;
  };

/**
 * The policy for the newest run whose policy the viewer may read, at the
 * level their roles allow. Undefined when runs exist but none's
 * policy is readable (the caller answers 403). `audit` runs before the
 * document is returned and throws if it cannot record the read.
 */
export async function policyView(state: FactoryState, who: Identity, subjectOf: (runId: string) => Subject, context: FloorContext | undefined, audit: (runId: string) => void): Promise<PolicyView | undefined> {
  const runs = Object.entries(state.runs).sort(([a, x], [b, y]) => (x.started_at < y.started_at ? 1 : x.started_at > y.started_at ? -1 : a < b ? 1 : -1));
  if (runs.length === 0 || !context) return { status: "not_recorded" };
  for (const [runId, run] of runs) {
    const subject = subjectOf(runId);
    const level = anyRoleGrants("policy", who.roles, subject) ? "full" : anyRoleGrants("policy", who.roles, { ...subject, summary: true }) ? "summary" : null;
    if (!level) continue;
    const policy = await context.policy();
    const document = level === "full" ? policy.document : Object.fromEntries(SUMMARY_KEYS.filter((k) => k in policy.document).map((k) => [k, policy.document[k]]));
    audit(runId);
    return { status: "available", run_id: runId, run_digest: run.policy_digest, current_digest: policy.digest, level, document };
  }
  return undefined;
}
