// W3-CORE-005. Symphony SPEC.md §4.2, §9; design.md §11.2.
// Real git worktrees and real filesystem copies throughout — no mocking
// what should be real-tested (principle I.10).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, lstatSync, chmodSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

// The module under test deliberately makes mirrored trees read-only —
// test cleanup has to reverse that before rmSync can delete them.
function makeWritableRecursive(path: string): void {
  if (!existsSync(path)) return;
  const st = statSync(path);
  if (st.isDirectory()) {
    chmodSync(path, 0o755);
    for (const entry of readdirSync(path)) makeWritableRecursive(join(path, entry));
  } else {
    chmodSync(path, 0o644);
  }
}

function cleanupDir(path: string): void {
  makeWritableRecursive(path);
  rmSync(path, { recursive: true, force: true });
}

import {
  sanitizeWorkspaceKey,
  resolveWorkspacePath,
  createWorkspace,
  mirrorIgnoredPath,
  mirrorIgnoredPaths,
  WorkspacePathViolationError,
} from "../../cli/src/loop/workspace.ts";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initRepo(dir: string): void {
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "test@example.invalid"], dir);
  git(["config", "user.name", "Test"], dir);
  writeFileSync(join(dir, "README.md"), "hello\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
}

describe("sanitizeWorkspaceKey (SPEC.md §4.2, §9.5 Invariant 3)", () => {
  it("leaves an already-allowed identifier unchanged", () => {
    assert.equal(sanitizeWorkspaceKey("KT-104"), "KT-104");
  });

  it("replaces disallowed characters with _ and appends a stable 64-bit hash suffix", () => {
    const key = sanitizeWorkspaceKey("proj/KAN 104");
    assert.match(key, /^proj_KAN_104-[0-9a-f]{16}$/);
    assert.equal(sanitizeWorkspaceKey("proj/KAN 104"), key, "must be deterministic for the same input");
  });

  it("gives distinct identifiers that sanitize to the same text different, collision-resistant keys", () => {
    const a = sanitizeWorkspaceKey("proj/KAN#104");
    const b = sanitizeWorkspaceKey("proj KAN 104");
    assert.notEqual(a, b);
  });
});

describe("resolveWorkspacePath (SPEC.md §9.5 Invariant 2)", () => {
  it("resolves a normal key under the workspace root", () => {
    const path = resolveWorkspacePath("/tmp/workspaces", "KT-104");
    assert.equal(path, "/tmp/workspaces/KT-104");
  });

  it("rejects a key that would escape the workspace root", () => {
    assert.throws(() => resolveWorkspacePath("/tmp/workspaces", "../../etc/passwd"), WorkspacePathViolationError);
  });
});

describe("createWorkspace — real git worktrees (SPEC.md §9.2, design.md §11.2)", () => {
  let repoRoot: string;
  let workspaceRoot: string;

  before(() => {
    repoRoot = mkdtempSync(join(tmpdir(), "tera-ws-repo-"));
    initRepo(repoRoot);
    workspaceRoot = mkdtempSync(join(tmpdir(), "tera-ws-root-"));
  });
  after(() => {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it("creates a real git worktree, createdNow=true the first time", () => {
    const result = createWorkspace(repoRoot, workspaceRoot, "KT-1", "main");
    assert.equal(result.createdNow, true);
    assert.ok(existsSync(join(result.path, "README.md")));
    assert.ok(existsSync(join(result.path, ".git")));
  });

  it("reuses the same workspace on a second call, createdNow=false (§9.1 persistence)", () => {
    const result = createWorkspace(repoRoot, workspaceRoot, "KT-1", "main");
    assert.equal(result.createdNow, false);
  });

  it("two concurrent units get isolated worktrees — a write in one is invisible in the other (AC1)", () => {
    const unitA = createWorkspace(repoRoot, workspaceRoot, "KAN-A", "main");
    const unitB = createWorkspace(repoRoot, workspaceRoot, "KAN-B", "main");
    writeFileSync(join(unitA.path, "sentinel.txt"), "only in A\n");
    assert.ok(existsSync(join(unitA.path, "sentinel.txt")));
    assert.equal(existsSync(join(unitB.path, "sentinel.txt")), false, "unit B's worktree must be unaffected by unit A's write");
  });
});

describe("mirrorIgnoredPath — read-only, never a writable symlink (AC2)", () => {
  let sourceRoot: string;
  let workspacePath: string;

  before(() => {
    sourceRoot = mkdtempSync(join(tmpdir(), "tera-ws-src-"));
    mkdirSync(join(sourceRoot, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(sourceRoot, "node_modules", "left-pad", "index.js"), "module.exports = () => {};\n");
    workspacePath = mkdtempSync(join(tmpdir(), "tera-ws-target-"));
  });
  after(() => {
    rmSync(sourceRoot, { recursive: true, force: true });
    cleanupDir(workspacePath);
  });

  it("mirrors the directory contents", () => {
    mirrorIgnoredPath(sourceRoot, workspacePath, "node_modules");
    assert.ok(existsSync(join(workspacePath, "node_modules", "left-pad", "index.js")));
  });

  it("the mirrored file is read-only, not a writable symlink", () => {
    const target = join(workspacePath, "node_modules", "left-pad", "index.js");
    const st = lstatSync(target);
    assert.equal(st.isSymbolicLink(), false);
    assert.throws(() => writeFileSync(target, "tampered"), /EACCES|EPERM/);
  });

  it("the mirrored directory itself is read-only (cannot add a new file into it)", () => {
    const dir = join(workspacePath, "node_modules", "left-pad");
    assert.throws(() => writeFileSync(join(dir, "new-file.js"), "x"), /EACCES|EPERM/);
  });

  it("mirroring a path that doesn't exist in source is a silent no-op", () => {
    assert.doesNotThrow(() => mirrorIgnoredPath(sourceRoot, workspacePath, "does-not-exist"));
    assert.equal(existsSync(join(workspacePath, "does-not-exist")), false);
  });
});

describe("mirrorIgnoredPaths — git exclude, never the consumer's .gitignore (design.md §11.2)", () => {
  it("writes exclusions to the worktree's own git exclude file", () => {
    const repoRoot = mkdtempSync(join(tmpdir(), "tera-ws-repo2-"));
    initRepo(repoRoot);
    const workspaceRoot = mkdtempSync(join(tmpdir(), "tera-ws-root2-"));
    const sourceRoot = mkdtempSync(join(tmpdir(), "tera-ws-src2-"));
    mkdirSync(join(sourceRoot, "node_modules"), { recursive: true });
    writeFileSync(join(sourceRoot, "node_modules", "pkg.json"), "{}");

    const ws = createWorkspace(repoRoot, workspaceRoot, "KT-9", "main");
    mirrorIgnoredPaths(sourceRoot, ws.path, ["node_modules"]);

    const excludeFile = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: ws.path, encoding: "utf8" }).trim();
    const excludeContent = readFileSync(excludeFile, "utf8");
    assert.match(excludeContent, /node_modules/);

    // Never written to the consumer's own .gitignore.
    const gitignorePath = join(repoRoot, ".gitignore");
    assert.equal(existsSync(gitignorePath), false);

    rmSync(repoRoot, { recursive: true, force: true });
    cleanupDir(workspaceRoot);
    rmSync(sourceRoot, { recursive: true, force: true });
  });
});
