// Where a unit's work stands on the git host: its pull
// request merged, closed, still open, or none opened. With no git host,
// merged once the default branch contains the unit's commit. The one place
// the loop asks, for a unit waiting on a person's merge past an exception
// and for any unit whose pull request may have been merged outside it.

import { spawnSync } from "node:child_process";

import { callAdapter } from "../adapters/loader.ts";
import { unitHead } from "../certify/exception.ts";
import { readEventLog } from "./event-log.ts";
import { eventsPath } from "./run-registry.ts";

// Local git on an existing clone; 30s covers a cold repository.
const GIT_TIMEOUT_MS = 30_000;
// One host API call; the loader's default adapter budget.
const ADAPTER_TIMEOUT_MS = 60_000;

export type PullRequestState =
  | { readonly kind: "merged"; readonly mergedBy: string | null; readonly mergeCommit: string | null; readonly prNumber?: number }
  | { readonly kind: "closed"; readonly prNumber: number }
  | { readonly kind: "open" }
  | { readonly kind: "none" };

export interface PullRequestOptions {
  readonly consumerRoot: string;
  readonly runDir: string;
  readonly unitId: string;
  readonly gitHost: string;
  readonly defaultBase: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** The unit's work on the host now; a host that cannot be read now says `open`, to be asked again next pass. */
export async function pullRequestState(o: PullRequestOptions): Promise<PullRequestState> {
  if (o.gitHost === "none") {
    const head = unitHead(o.consumerRoot, o.unitId);
    // A branch with nothing checked on it may hold no commit of its own, and so sits inside the default branch already.
    const built = readEventLog(eventsPath(o.runDir)).some((e) => e.unit_id === o.unitId && e.type === "gate.finished");
    if (head === null || !built) return { kind: "none" };
    const merged = spawnSync("git", ["merge-base", "--is-ancestor", head, o.defaultBase], { cwd: o.consumerRoot, timeout: GIT_TIMEOUT_MS }).status === 0;
    if (!merged) return { kind: "open" };
    const tip = spawnSync("git", ["rev-parse", o.defaultBase], { cwd: o.consumerRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    return { kind: "merged", mergedBy: null, mergeCommit: tip.status === 0 ? tip.stdout.trim() : null };
  }
  const opened = readEventLog(eventsPath(o.runDir)).filter((e) => e.unit_id === o.unitId && e.type === "unit.pr_opened").at(-1);
  const prNumber = (opened?.payload as { pr_number?: number } | undefined)?.pr_number;
  if (prNumber === undefined) return { kind: "none" };
  const r = await callAdapter({
    category: "git", impl: o.gitHost, fn: "tera_git_pr_view", args: [String(prNumber), "state,mergedBy,mergeCommit"], repoRoot: o.consumerRoot, timeoutMs: ADAPTER_TIMEOUT_MS,
    ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}),
  }).catch(() => undefined);
  const pr = (r?.parsed as { ok?: boolean; pr?: { state?: string; mergedBy?: { login?: string } | null; mergeCommit?: { oid?: string } | null } } | undefined)?.pr;
  if (pr?.state === "MERGED") return { kind: "merged", mergedBy: pr.mergedBy?.login ?? null, mergeCommit: pr.mergeCommit?.oid ?? null, prNumber };
  if (pr?.state === "CLOSED") return { kind: "closed", prNumber };
  return { kind: "open" };
}
