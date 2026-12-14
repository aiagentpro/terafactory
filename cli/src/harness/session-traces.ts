// What an agent's own tooling keeps about a folder it worked in: Claude
// Code's session transcripts under ~/.claude/projects, one folder per
// working directory, and Codex's session rollouts under ~/.codex/sessions,
// each naming its working directory on its first line. On the platform the
// agents of setup and the environment proof run with one home, so deleting
// a project or an organization removes what they kept of its checkouts
// (ADR-090 D8).

import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// The start of a Codex rollout that holds its session_meta's working directory.
const ROLLOUT_HEAD_BYTES = 64 * 1024;

/** Claude Code's folder name for a working directory: every character but a letter or digit becomes a hyphen. */
export const claudeProjectName = (dir: string): string => resolve(dir).replace(/[^a-zA-Z0-9]/g, "-");

/**
 * Removes the agent session history kept in `home` for `root` and every
 * folder under it. `others` are folders that still exist beside it: a
 * Claude Code folder name is ambiguous between `web` and `web-2`, and a
 * name another one of them claims more closely is kept. Returns how many
 * transcripts were removed.
 */
export function removeSessionTraces(root: string, others: readonly string[] = [], home: string = homedir(), env: NodeJS.ProcessEnv = process.env): number {
  return removeClaudeProjects(root, others, join(home, ".claude", "projects")) + removeCodexRollouts(root, join(env["CODEX_HOME"] ?? join(home, ".codex"), "sessions"));
}

function removeClaudeProjects(root: string, others: readonly string[], dir: string): number {
  if (!existsSync(dir)) return 0;
  const own = claudeProjectName(root);
  const claims = (name: string, enc: string): boolean => name === enc || name.startsWith(`${enc}-`);
  const rivals = others.map(claudeProjectName).filter((enc) => enc.length > own.length);
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!claims(name, own) || rivals.some((enc) => claims(name, enc))) continue;
    rmSync(join(dir, name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

function removeCodexRollouts(root: string, dir: string): number {
  if (!existsSync(dir)) return 0;
  const under = resolve(root);
  let removed = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const file = join(entry.parentPath, entry.name);
    const cwd = rolloutCwd(file);
    if (cwd === null || (cwd !== under && !cwd.startsWith(`${under}/`))) continue;
    rmSync(file, { force: true });
    removed += 1;
  }
  return removed;
}

/** The working directory a Codex rollout's session_meta names, or null. */
function rolloutCwd(file: string): string | null {
  const buf = Buffer.alloc(ROLLOUT_HEAD_BYTES);
  const fd = openSync(file, "r");
  let read = 0;
  try {
    read = readSync(fd, buf, 0, buf.length, 0);
  } finally {
    closeSync(fd);
  }
  const head = buf.subarray(0, read).toString("utf8").split("\n")[0] ?? "";
  const literal = /"cwd":("(?:[^"\\]|\\.)*")/.exec(head)?.[1];
  return literal ? (JSON.parse(literal) as string) : null;
}
