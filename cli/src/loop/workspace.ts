// Per-unit workspace creation and ignored-path mirroring (W3-CORE-005,
// FR-EXEC-03). Normative source: openai/symphony SPEC.md §4.2 (workspace
// key derivation), §9 (Workspace Management and Safety). Extension beyond
// the spec (design.md §11.2): terafactory's workspace is a `git worktree`,
// not a bare directory, and mirrors gitignored dependency paths read-only
// so a session has `node_modules`/etc. available without ever being able
// to corrupt the source tree those paths were copied from.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, chmodSync, readdirSync, cpSync, appendFileSync, lstatSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

const DISALLOWED_CHAR = /[^A-Za-z0-9._-]/g;
const ALL_ALLOWED = /^[A-Za-z0-9._-]+$/;

/** SPEC.md §4.2 / §9.5 Invariant 3. */
export function sanitizeWorkspaceKey(identifier: string): string {
  if (ALL_ALLOWED.test(identifier)) return identifier;
  const sanitized = identifier.replace(DISALLOWED_CHAR, "_");
  // >= 64 bits of entropy, allowed-chars-only, stable for the same input.
  const hashSuffix = createHash("sha256").update(identifier).digest("hex").slice(0, 16);
  return `${sanitized}-${hashSuffix}`;
}

export class WorkspacePathViolationError extends Error {
  constructor(path: string, root: string) {
    super(`workspace path ${path} escapes workspace root ${root}`);
    this.name = "WorkspacePathViolationError";
  }
}

/** SPEC.md §9.5 Invariant 2 — the resolved path must stay inside workspace root. */
export function resolveWorkspacePath(workspaceRoot: string, workspaceKey: string): string {
  const absRoot = resolve(workspaceRoot);
  const path = resolve(absRoot, workspaceKey);
  if (path !== absRoot && !path.startsWith(absRoot + sep)) {
    throw new WorkspacePathViolationError(path, absRoot);
  }
  return path;
}

export interface WorkspaceResult {
  readonly path: string;
  readonly workspaceKey: string;
  readonly createdNow: boolean;
}

/**
 * SPEC.md §9.2, extended per design.md §11.2: a detached `git worktree`
 * rooted at `baseBranch`, one per unit, reused across runs for the same
 * identifier (workspaces are never auto-deleted on success).
 */
export function createWorkspace(
  repoRoot: string,
  workspaceRoot: string,
  identifier: string,
  baseBranch: string,
): WorkspaceResult {
  const workspaceKey = sanitizeWorkspaceKey(identifier);
  const path = resolveWorkspacePath(workspaceRoot, workspaceKey);
  const createdNow = !existsSync(path);
  if (createdNow) {
    mkdirSync(dirname(path), { recursive: true });
    execFileSync("git", ["worktree", "add", "--detach", path, baseBranch], { cwd: repoRoot, stdio: "pipe" });
  }
  return { path, workspaceKey, createdNow };
}

export function removeWorkspace(repoRoot: string, path: string): void {
  execFileSync("git", ["worktree", "remove", "--force", path], { cwd: repoRoot, stdio: "pipe" });
}

function gitPath(workspacePath: string, relPath: string): string {
  return execFileSync("git", ["rev-parse", "--git-path", relPath], { cwd: workspacePath, encoding: "utf8" }).trim();
}

/** design.md §11.2 — exclusions live in the worktree's own git exclude file, never the consumer's .gitignore. */
export function excludeMirroredPaths(workspacePath: string, relativePaths: readonly string[]): void {
  if (relativePaths.length === 0) return;
  const excludeFile = gitPath(workspacePath, "info/exclude");
  mkdirSync(dirname(excludeFile), { recursive: true });
  appendFileSync(excludeFile, relativePaths.map((p) => `${p}\n`).join(""), "utf8");
}

function makeReadOnlyRecursive(path: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return; // never created by this module; left alone if pre-existing
  if (st.isDirectory()) {
    for (const entry of readdirSync(path)) makeReadOnlyRecursive(join(path, entry));
    chmodSync(path, 0o555);
  } else {
    chmodSync(path, 0o444);
  }
}

/**
 * Mirrors `relativePath` (a gitignored dependency directory, e.g.
 * node_modules) from `sourceRoot` into `workspacePath`, read-only. Tries
 * a filesystem clone (copy-on-write on APFS/Btrfs/XFS) first and falls
 * back to a plain recursive copy when unsupported — either way the
 * result is chmod'd read-only afterward, so the guarantee ("read-only or
 * copy-on-write, never a writable symlink") holds regardless of which
 * copy mechanism actually landed.
 */
export function mirrorIgnoredPath(sourceRoot: string, workspacePath: string, relativePath: string): void {
  const source = join(sourceRoot, relativePath);
  if (!existsSync(source)) return;
  const target = join(workspacePath, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  try {
    execFileSync("cp", ["-Rc", source, target], { stdio: "pipe" }); // macOS APFS clonefile
  } catch {
    cpSync(source, target, { recursive: true, dereference: true });
  }
  makeReadOnlyRecursive(target);
}

export function mirrorIgnoredPaths(sourceRoot: string, workspacePath: string, relativePaths: readonly string[]): void {
  for (const relativePath of relativePaths) {
    mirrorIgnoredPath(sourceRoot, workspacePath, relativePath);
  }
  excludeMirroredPaths(workspacePath, relativePaths);
}
