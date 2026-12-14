// The one change setup makes to a repository's CI (ADR-066 D7): the
// job's unit test step writes its per-test report, and a step after it
// uploads the report as an artifact, so certification judges each
// criterion's named test from the CI's own run as it would from this
// machine. The edit is line by line, in setup's own pull request for a
// person to review; every other line of the workflow is left as it was.
// Nothing is changed when the step cannot be found exactly.

import { basename } from "node:path";

import type { CiReport } from "../config/config-loader.ts";
import type { CiJob } from "./detect-checks.ts";

// The action that uploads the report; the major version GitHub supports today.
const UPLOAD_ACTION = "actions/upload-artifact@v4";

const indentOf = (line: string): number => line.length - line.trimStart().length;
const blankOrComment = (line: string): boolean => line.trim() === "" || line.trim().startsWith("#");
// A run value as a plain YAML scalar where it can be one, else quoted.
const scalar = (text: string): string => (/(^[-?:,[\]{}#&*!|>'"%@`\s])|(:\s)|(\s#)|(\s$)/.test(text) ? JSON.stringify(text) : text);
const unquoted = (value: string): string => {
  const v = value.trim();
  if (v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      // Not a JSON-compatible string: compared as written.
      return v;
    }
  }
  return v.startsWith("'") && v.endsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v;
};

/** The artifact a job's report is uploaded as, and what certification reads back. */
export function ciReportFor(job: CiJob & { readonly report: NonNullable<CiJob["report"]> }): CiReport {
  const slug = job.job.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return { artifact: `terafactory-report-${slug}`, file: basename(job.report.path), format: job.report.format };
}

/** The lines [start, end) of `job` under the workflow's `jobs:`, or null. */
function jobBlock(lines: readonly string[], job: string): [number, number] | null {
  const jobs = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l));
  if (jobs < 0) return null;
  const key = new RegExp(`^(\\s+)(["']?)${job.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}\\2:\\s*(#.*)?$`);
  const at = lines.findIndex((l, i) => i > jobs && key.test(l));
  if (at < 0) return null;
  const indent = indentOf(lines[at]!);
  let end = at + 1;
  while (end < lines.length && (blankOrComment(lines[end]!) || indentOf(lines[end]!) > indent)) end++;
  return [at, end];
}

/**
 * The workflow text with `job`'s unit test step writing its report and a
 * step after it uploading the report as `report.artifact`; null when the
 * job or the step cannot be found exactly as detected.
 */
export function withReportUpload(text: string, job: CiJob & { readonly report: NonNullable<CiJob["report"]> }, report: CiReport): string | null {
  const lines = text.split("\n");
  const block = jobBlock(lines, job.job);
  if (!block) return null;
  const runLine = lines.findIndex((l, i) => {
    if (i < block[0] || i >= block[1]) return false;
    const m = /^\s*(- )?run:\s*(.*)$/.exec(l);
    return m !== null && unquoted(m[2]!) === job.report.original;
  });
  if (runLine < 0) return null;
  const m = /^(\s*(- )?run:)\s*.*$/.exec(lines[runLine]!)!;
  lines[runLine] = `${m[1]} ${scalar(job.report.run)}`;
  // The step starts at its "- " line: the run line itself, or the nearest one above it at a smaller indent.
  let start = runLine;
  if (!/^\s*- /.test(lines[runLine]!)) {
    while (start > block[0] && !(/^\s*- /.test(lines[start]!) && indentOf(lines[start]!) < indentOf(lines[runLine]!))) start--;
    if (start === block[0]) return null;
  }
  const dash = indentOf(lines[start]!);
  let end = runLine + 1;
  while (end < block[1] && (blankOrComment(lines[end]!) || indentOf(lines[end]!) > dash)) end++;
  while (end > runLine + 1 && lines[end - 1]!.trim() === "") end--;
  const sp = " ".repeat(dash);
  lines.splice(end, 0,
    `${sp}- name: Upload the test report for terafactory`,
    `${sp}  if: always()`,
    `${sp}  uses: ${UPLOAD_ACTION}`,
    `${sp}  with:`,
    `${sp}    name: ${report.artifact}`,
    `${sp}    path: ${job.report.path}`,
    `${sp}    if-no-files-found: warn`,
  );
  return lines.join("\n");
}
