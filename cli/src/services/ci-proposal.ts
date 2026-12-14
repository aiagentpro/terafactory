// The change setup would have made to a hosted project's CI (ADR-090 D6):
// the step that uploads each job's per-test report. On the platform it is
// kept here as a proposal, never written to the repository; the Environment
// page offers it as a finding a person may open as one pull request, and,
// once the default branch's CI uploads the reports, as the settings that
// read them. Certification never reads a report the CI does not upload.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { CiReport } from "../config/config-loader.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";

// Local git on the checkout; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

export interface CiProposal {
  readonly schema_version: 1;
  /** Each edited workflow's whole new text, by path. */
  readonly edits: Readonly<Record<string, string>>;
  /** What certification reads once the CI uploads them: certify.ci_reports, by gate. */
  readonly reports: Readonly<Record<string, CiReport>>;
}

const proposalPath = (root: string): string => join(runtimeDir(root), "bootstrap", "ci-proposal.json");

export function writeCiProposal(root: string, edits: Readonly<Record<string, string>>, reports: Readonly<Record<string, CiReport>>): void {
  mkdirSync(join(runtimeDir(root), "bootstrap"), { recursive: true });
  atomicWriteFileSync(proposalPath(root), `${JSON.stringify({ schema_version: 1, edits, reports } satisfies CiProposal, null, 2)}\n`);
}

export function readCiProposal(root: string): CiProposal | null {
  const path = proposalPath(root);
  if (!existsSync(path)) return null;
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as CiProposal;
    return p.schema_version === 1 && Object.keys(p.reports).length > 0 ? p : null;
  } catch {
    return null;
  }
}

/** Whether `ref`'s workflows upload every report the proposal names: its pull request, or the same step, is on the default branch. */
export function reportsUploadedAt(root: string, ref: string, proposal: CiProposal): boolean {
  const workflows = Object.keys(proposal.edits).map((path) => spawnSync("git", ["show", `${ref}:${path}`], { cwd: root, encoding: "utf8", timeout: GIT_TIMEOUT_MS })).map((r) => (r.status === 0 ? r.stdout : "")).join("\n");
  return Object.values(proposal.reports).every((r) => workflows.includes(r.artifact));
}
