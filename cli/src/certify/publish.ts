// Certificate publication as a `terafactory/certify` Check Run (W2-CERT-009,
// FR-CERT-04, design.md §9.8). CERTIFIED is `success`; every other verdict
// is `failure` — never `neutral` or `skipped`, which a host counts as a
// satisfied required check. The summary carries the same label as the CLI.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Certificate } from "../types/generated/certificate.ts";
import { callAdapter } from "../adapters/loader.ts";
import { certificateHeadline } from "./label.ts";
import { redactText } from "../harness/redaction.ts";

export const CHECK_RUN_NAME = "terafactory/certify";

export type CheckRunConclusion = "success" | "failure";

export function checkRunConclusion(certificate: Pick<Certificate, "verdict">): CheckRunConclusion {
  return certificate.verdict === "CERTIFIED" ? "success" : "failure";
}

/** Markdown summary; its first line is the Check Run title. `reasons` are the decision's rendered reasons. */
export function renderCheckRunSummary(certificate: Certificate, reasons: readonly string[] = []): string {
  const lines = [
    `# ${certificateHeadline(certificate)}`,
    "",
    `Subject \`${certificate.subject.commit}\` · policy \`${certificate.policy.ref}\` (\`${certificate.policy.digest}\`) · certificate \`${certificate.certificate_id}\``,
    "",
    "| Required check | Outcome | Evidence |",
    "|---|---|---|",
    ...certificate.checks.required.map((c) => `| \`${c.gate_id}\` | ${c.outcome} | ${c.evidence_id ? `\`${c.evidence_id}\`` : "none"} |`),
  ];
  if (reasons.length > 0) lines.push("", "Not certified because:", ...reasons.map((r) => `- ${r}`));
  // An exception never passes this check (ADR-069 D3): it tells the person with the rights to merge past it why they may.
  const exceptions = certificate.exceptions ?? [];
  if (exceptions.length > 0) {
    lines.push("", "A person may merge this past these checks, which fail the same way on the base branch, while their fix is open:",
      ...exceptions.map((e) => `- \`${e.gate_id}\`: exception granted by ${e.granted_by.join(" and ")}; fix ${e.fix} (\`${e.exception_id}\`)`),
      "", "This check stays failed: merging past it is a person's decision, never terafactory's.");
  }
  lines.push("", "CERTIFIED is never production approval.");
  return `${lines.join("\n")}\n`;
}

export class CheckRunPublishError extends Error {
  readonly failure_mode = "git_error";
  constructor(message: string, readonly adapter: string) {
    super(message);
    this.name = "CheckRunPublishError";
  }
}

export interface PublishOptions {
  readonly repoRoot: string;
  /** `project.git_host` from the trusted policy. */
  readonly gitHost: string;
  readonly certificate: Certificate;
  readonly reasons?: readonly string[];
  readonly detailsUrl?: string;
  readonly adapterRoot?: string;
  readonly timeoutMs?: number;
}

export type PublishResult =
  | { readonly kind: "published"; readonly via: "check_run" | "commit_status"; readonly checkRunId: number | null; readonly htmlUrl: string | null }
  | { readonly kind: "not_configured" };

/** Publishes the certificate's Check Run through the git adapter. Throws CheckRunPublishError (`git_error`) on host failure. */
export async function publishCheckRun(opts: PublishOptions): Promise<PublishResult> {
  const dir = mkdtempSync(join(tmpdir(), "tera-check-run-"));
  try {
    const summaryPath = join(dir, "summary.md");
    writeFileSync(summaryPath, redactText(renderCheckRunSummary(opts.certificate, opts.reasons)));
    const result = await callAdapter({
      category: "git",
      impl: opts.gitHost,
      fn: "tera_git_check_run_publish",
      args: [opts.certificate.subject.commit, CHECK_RUN_NAME, checkRunConclusion(opts.certificate), summaryPath, opts.detailsUrl ?? ""],
      repoRoot: opts.repoRoot,
      ...(opts.adapterRoot ? { terafactoryRoot: opts.adapterRoot } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    const body = result.parsed as { ok?: boolean; reason?: string; kind?: string; check_run_id?: number; html_url?: string } | undefined;
    if (body?.ok === false && body.reason === "not_configured") return { kind: "not_configured" };
    if (body?.ok !== true) throw new CheckRunPublishError(`tera_git_check_run_publish failed: ${body?.reason ?? "no response"}`, `git/${opts.gitHost}`);
    return { kind: "published", via: body.kind === "commit_status" ? "commit_status" : "check_run", checkRunId: body.check_run_id ?? null, htmlUrl: body.html_url ?? null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
