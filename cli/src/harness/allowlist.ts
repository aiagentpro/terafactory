// Command/path/network allowlist enforcement (W3-RUNNER-004, FR-EXEC-02,
// NFR-SECURITY-03). Design: docs/design.md §11.1. Complements
// permission-tier.ts: that module fails a session closed at startup
// when a limit the target protocol structurally cannot express is
// requested (`harness_policy_unsupported`); this module enforces the
// limits that ARE checkable per-attempt, catching a violation before
// it executes and auditing it (`forbidden_command`,
// factory/guardrails.md §3), on every command-execution / file-change
// approval request both harness clients already route through.
//
// This is a defense-in-depth net, not a sandbox: it can only see what
// the agent protocol actually routes through an approval request. A
// permissive declared sandbox policy may execute some things without
// ever asking — that gap is exactly why permission-tier.ts still fails
// closed for factory.allowed_commands rather than relying on this
// module alone to guarantee it.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface AllowlistPolicy {
  readonly worktree: string;
  readonly networkAccess: boolean;
}

// unannounced_file_change: an approval for a change whose target paths were never announced, so none could be checked.
export type AllowlistViolationKind = "path_outside_worktree" | "network_command_while_disabled" | "unannounced_file_change";

export interface AllowlistViolation {
  readonly kind: AllowlistViolationKind;
  readonly detail: string;
}

// Heuristic network-touching command detection (best-effort — this is
// not a sandbox, it inspects the requested command line, not runtime
// syscalls). Kept as a small, explicit, auditable list rather than a
// clever pattern, per principle A.6 (magic values named, not inferred).
const NETWORK_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "curl", "wget", "nc", "netcat", "ssh", "scp", "sftp", "ftp", "telnet", "rsync",
]);

/**
 * The absolute path with symlinks resolved through its nearest existing
 * ancestor, so /var/... and /private/var/... (macOS) compare equal and a
 * not-yet-created file still resolves.
 */
export function canonicalPath(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canonicalPath(parent), basename(abs));
  }
}

/** A path the agent reported, relative to the worktree — symlinked spellings (/var vs /private/var) resolved first. */
export function worktreeRelative(worktree: string, path: string): string {
  if (!isAbsolute(path)) return path;
  return relative(canonicalPath(worktree), canonicalPath(path));
}

function isPathOutsideWorktree(path: string, worktree: string): boolean {
  const absWorktree = canonicalPath(worktree);
  const absPath = canonicalPath(resolve(worktree, path));
  return absPath !== absWorktree && !absPath.startsWith(absWorktree + sep);
}

function commandTouchesNetwork(command: readonly string[]): boolean {
  const executable = command[0]?.split("/").pop();
  if (executable && NETWORK_COMMAND_NAMES.has(executable)) return true;
  // `git clone/fetch/pull` over http(s) is a common escape hatch worth
  // catching explicitly even though `git` itself isn't network-only.
  if (executable === "git" && command.some((arg) => /^https?:\/\//.test(arg))) return true;
  return false;
}

/**
 * Checks one command-execution request. Returns a violation (never
 * throws) so the caller can reply to the approval request and audit
 * the block before returning — "fails before execution" per the AC.
 */
export function checkCommandExecution(policy: AllowlistPolicy, command: readonly string[], cwd?: string): AllowlistViolation | null {
  if (cwd && isPathOutsideWorktree(cwd, policy.worktree)) {
    return { kind: "path_outside_worktree", detail: `command cwd "${cwd}" is outside worktree "${policy.worktree}"` };
  }
  if (!policy.networkAccess && commandTouchesNetwork(command)) {
    return { kind: "network_command_while_disabled", detail: `command "${command.join(" ")}" appears network-touching but networkAccess is disabled` };
  }
  return null;
}

/** Checks one file-change request's target path. */
export function checkFileChange(policy: AllowlistPolicy, path: string): AllowlistViolation | null {
  if (isPathOutsideWorktree(path, policy.worktree)) {
    return { kind: "path_outside_worktree", detail: `file change target "${path}" is outside worktree "${policy.worktree}"` };
  }
  return null;
}
