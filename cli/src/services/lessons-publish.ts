// Lessons live on terafactory's records branch (ADR-082,
// FR-LEARN-01, guardrails.md §8). The learn step appends each finished
// ticket's lesson to AGENTS.memory.md in the repository root's working
// tree, where every ticket's instructions read it at once; it is pushed to
// the records branch beside certificates and provenance, never committed to
// the default branch and never opened as a pull request. A checkout that
// has no lessons yet (a fresh clone) starts from the records branch's.

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { publishRecords, type RecordsPublication } from "../certify/records.ts";
import { LESSONS_FILE } from "./policy-publish.ts";

export { LESSONS_FILE };
// Local git on an existing clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
const LESSONS_MESSAGE = "terafactory: record lessons from finished tickets";

const git = (cwd: string, args: readonly string[]): { readonly ok: boolean; readonly out: string } => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS });
  return { ok: r.status === 0 && !r.error, out: r.stdout ?? "" };
};

/**
 * Keeps the learn step's lessons out of the default branch (ADR-082 D5): a
 * repository that tracks AGENTS.memory.md (set up before lessons moved) has
 * its local changes ignored, so the default branch's copy stays as people
 * made it; the lessons then live on the records branch. Idempotent.
 */
export function keepLessonsOffDefaultBranch(consumerRoot: string): void {
  if (!git(consumerRoot, ["ls-files", "--error-unmatch", LESSONS_FILE]).ok) return;
  git(consumerRoot, ["update-index", "--skip-worktree", LESSONS_FILE]);
}

/**
 * A checkout with no lessons of its own takes the records branch's, as the
 * host last had them: a new server, or a clone, keeps what the line learned.
 * Nothing when there are none there, or the file exists already.
 */
export function seedLessons(consumerRoot: string, recordsBranch: string): boolean {
  const path = join(consumerRoot, LESSONS_FILE);
  if (existsSync(path)) return false;
  for (const ref of [`refs/remotes/origin/${recordsBranch}`, `refs/heads/${recordsBranch}`]) {
    const shown = git(consumerRoot, ["show", `${ref}:${LESSONS_FILE}`]);
    if (!shown.ok) continue;
    writeFileSync(path, shown.out);
    return true;
  }
  return false;
}

export interface LessonsOptions {
  readonly recordsBranch: string;
  readonly gitHost: string;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Pushes AGENTS.memory.md to the records branch when it differs from the
 * branch's copy. Null when there is no lessons file; throws RecordsError
 * when the commit or push fails.
 */
export async function publishLessons(consumerRoot: string, o: LessonsOptions): Promise<RecordsPublication | null> {
  const path = join(consumerRoot, LESSONS_FILE);
  if (!existsSync(path)) return null;
  keepLessonsOffDefaultBranch(consumerRoot);
  return publishRecords({
    repoRoot: consumerRoot, branch: o.recordsBranch, gitHost: o.gitHost,
    files: [{ from: path, path: LESSONS_FILE }], message: LESSONS_MESSAGE,
    ...(o.terafactoryRoot !== undefined ? { terafactoryRoot: o.terafactoryRoot } : {}), ...(o.env !== undefined ? { env: o.env } : {}),
  });
}
