// The end-of-run report in the unit's PR description, through the
// git adapter's `tera_git_pr_update_body`: the PR's description is where a
// reviewer reads what was done and what proves it.

import { callAdapter } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import type { EventEnvelope } from "../types/generated/events/envelope.ts";

export interface PublishReportOptions {
  /** agentic.config.yaml `project.git_host`. */
  readonly gitImpl: string;
  readonly repoRoot: string;
  readonly identifier: string;
  /** The unit's events; the PR is the last one `unit.pr_opened` names. */
  readonly events: readonly EventEnvelope[];
  /** The report as Markdown. */
  readonly report: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Replaces the unit's PR description with `Resolves <id>.` and the report.
 * A unit the loop opened no PR for, or a host with no PRs (not_configured),
 * is skipped. Returns a write-back error to report, or null: a refused
 * update never halts a unit whose verdict is already recorded.
 */
export async function publishReportToPr(o: PublishReportOptions): Promise<string | null> {
  const opened = o.events.filter((e) => e.type === "unit.pr_opened").at(-1);
  if (!opened) return null;
  const pr = String((opened.payload as { pr_number: number }).pr_number);
  const result = await callAdapter({
    category: "git", impl: o.gitImpl, fn: "tera_git_pr_update_body", args: [pr, redactText(`Resolves ${o.identifier}.\n\n${o.report}`)], repoRoot: o.repoRoot,
    ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}),
  });
  const parsed = result.parsed as { ok?: boolean; reason?: string } | undefined;
  if (parsed?.ok === true || parsed?.reason === "not_configured") return null;
  return `PR #${pr} description not updated: ${parsed?.reason ?? `exit ${result.exitCode}`}`;
}
