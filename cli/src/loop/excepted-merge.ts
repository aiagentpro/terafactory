// A unit waiting for a person to merge it past a baseline exception
// (ADR-069 D6). It stays verifying, not certified, while its pull
// request is open; each pass asks the host whether a person merged it (or,
// with no git host, whether the default branch contains its commit). Once
// merged, the loop ends it; closed without merging, or once the exception is
// void (D5), it halts with a way on.

import { spawnSync } from "node:child_process";

import { exceptionsInForce, unitHead, type InForce } from "../certify/exception.ts";
import type { PayloadCertifyExceptionGranted } from "../types/generated/events/certify-exception-granted.ts";
import type { CertificateVerdict } from "../types/generated/vocabulary.ts";
import { readEventLog } from "./event-log.ts";
import { pullRequestState } from "./pull-request-state.ts";
import { eventsPath } from "./run-registry.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;

export type ExceptedMerge =
  | { readonly kind: "waiting" }
  | { readonly kind: "merged"; readonly mergedBy: string | null; readonly mergeCommit: string | null; readonly prNumber?: number; readonly exceptions: readonly InForce[] }
  | { readonly kind: "closed"; readonly prNumber: number }
  | { readonly kind: "void"; readonly gate: string; readonly why: string };

export interface ExceptedMergeOptions {
  readonly consumerRoot: string;
  readonly runDir: string;
  readonly unitId: string;
  readonly gitHost: string;
  readonly defaultBase: string;
  /** The trusted policy's commit and digest, which the exception is bound to. */
  readonly trusted: { readonly commit: string; readonly digest: string };
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

const git = (cwd: string, args: readonly string[]): string | null => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** The exceptions a unit left verifying, not certified, was granted, latest per gate; empty when it is not such a unit. */
export function grantedExceptions(runDir: string, unitId: string): InForce[] {
  const events = readEventLog(eventsPath(runDir)).filter((e) => e.unit_id === unitId);
  const verdict = (events.filter((e) => e.type === "certify.decided").at(-1)?.payload as { verdict?: CertificateVerdict } | undefined)?.verdict;
  if (verdict === undefined || verdict === "CERTIFIED") return [];
  const latest = new Map<string, PayloadCertifyExceptionGranted>();
  for (const e of events) {
    const g = e.payload as unknown as PayloadCertifyExceptionGranted;
    if (e.type === "certify.exception_granted" && g.effective) latest.set(g.gate_id, g);
  }
  return [...latest.values()].map((g) => ({ exception_id: g.exception_id, gate_id: g.gate_id, fix: g.fix, granted_by: [...g.granted_by], digest: g.digest }));
}

/** Where a unit waiting on a person's merge stands; null when the unit is not waiting on one. */
export async function watchExceptedMerge(o: ExceptedMergeOptions): Promise<ExceptedMerge | null> {
  const exceptions = grantedExceptions(o.runDir, o.unitId);
  if (exceptions.length === 0) return null;
  const head = unitHead(o.consumerRoot, o.unitId);
  if (head === null) return { kind: "void", gate: exceptions[0]!.gate_id, why: "the unit's branch is gone" };

  const pr = await pullRequestState(o);
  if (pr.kind === "merged") return { ...pr, exceptions };
  if (pr.kind === "closed") return pr;
  if (pr.kind === "none" && o.gitHost !== "none") return { kind: "void", gate: exceptions[0]!.gate_id, why: "the unit has no pull request to merge" };

  // Still open: the exceptions must still hold for the unit as it is now (ADR-069 D5).
  const tree = git(o.consumerRoot, ["rev-parse", `${head}^{tree}`]);
  const base = git(o.consumerRoot, ["merge-base", head, o.trusted.commit]);
  if (!tree || !base) return { kind: "void", gate: exceptions[0]!.gate_id, why: "the unit's commit cannot be read here" };
  const held = exceptionsInForce(o.consumerRoot, o.unitId, { subject: { commit: head, tree, base }, policyDigest: o.trusted.digest, defaultBranch: o.defaultBase });
  const [gate, why] = [...held.void][0] ?? [];
  return gate !== undefined && why !== undefined ? { kind: "void", gate, why } : { kind: "waiting" };
}
