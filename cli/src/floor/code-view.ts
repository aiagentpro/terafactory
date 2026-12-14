// The code at a commit, for the Git page's Files (ADR-114, design.md §13.7
// Git): a directory's entries and a file's text, read from git's objects
// only, never from a worktree an agent is editing, and the arguments of the
// download that takes the code away. A ref is a branch name or a commit id;
// the viewer reads it only as codeReadable allows.

import { execFileSync } from "node:child_process";
import { codeReadable, type GitViewOptions } from "./git-view.ts";
import { GIT_READ_TIMEOUT_MS, runGit, tryGit } from "./git.ts";

/** A file larger than this is described, not shown: the page is for reading, the download for everything. */
export const FILE_VIEW_MAX_BYTES = 512 * 1024;
/** Entries listed per directory: more than anyone scrolls; the download holds the rest. */
export const TREE_MAX_ENTRIES = 5_000;
/** Bytes looked at for a NUL, as git itself does to call a file binary. */
const BINARY_SNIFF_BYTES = 8_000;
const SHA = /^[0-9a-f]{7,64}$/;
const MAX_PATH = 4_096;

export type CodeRef = { readonly kind: "ok"; readonly ref: string; readonly sha: string } | { readonly kind: "missing" } | { readonly kind: "denied"; readonly runId: string | null };

export interface CodeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "dir" | "file" | "submodule";
  readonly size: number | null;
}

export interface CodeTree {
  readonly ref: string;
  readonly sha: string;
  readonly path: string;
  readonly entries: readonly CodeEntry[];
  readonly truncated: boolean;
}

export interface CodeFile {
  readonly ref: string;
  readonly sha: string;
  readonly path: string;
  readonly size: number;
  /** Why the text is not shown: a NUL in its first bytes, or larger than FILE_VIEW_MAX_BYTES. */
  readonly withheld: "binary" | "too_large" | null;
  readonly text: string | null;
}

export type CodeLookup<T> = { readonly kind: "ok"; readonly value: T } | Exclude<CodeRef, { kind: "ok" }>;

/** A path inside the tree: empty for the root, else segments with no empty, `.` or `..` one. */
export function validCodePath(path: string): boolean {
  return path === "" || (path.length <= MAX_PATH && !path.includes("\0") && path.split("/").every((s) => s !== "" && s !== "." && s !== ".."));
}

/** `ref` as a commit the viewer may read: a branch of this repository by name, or a commit id. */
export function resolveCodeRef(opts: GitViewOptions, ref: string): CodeRef {
  const git = opts.git ?? runGit;
  const branches = (tryGit(git, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], opts.consumerRoot) ?? "").split("\n").filter(Boolean);
  const named = branches.includes(ref);
  if (!named && !SHA.test(ref)) return { kind: "missing" };
  const sha = tryGit(git, ["rev-parse", "--verify", "--quiet", `${named ? `refs/heads/${ref}` : ref}^{commit}`], opts.consumerRoot)?.trim();
  if (!sha) return { kind: "missing" };
  const access = codeReadable(opts, sha);
  return access.ok ? { kind: "ok", ref, sha } : { kind: "denied", runId: access.runId };
}

const KIND: Readonly<Record<string, CodeEntry["kind"]>> = { tree: "dir", blob: "file", commit: "submodule" };

/** One directory at `ref`: directories first, then files, each by name. */
export function codeTree(opts: GitViewOptions, ref: string, path: string): CodeLookup<CodeTree> {
  if (!validCodePath(path)) return { kind: "missing" };
  const at = resolveCodeRef(opts, ref);
  if (at.kind !== "ok") return at;
  const out = tryGit(opts.git ?? runGit, ["ls-tree", "-z", "-l", path === "" ? at.sha : `${at.sha}:${path}`], opts.consumerRoot);
  if (out === undefined) return { kind: "missing" };
  const all = out.split("\0").filter(Boolean).map((line): CodeEntry => {
    const tab = line.indexOf("\t");
    const [, type, , size] = line.slice(0, tab).split(/ +/) as [string, string, string, string];
    const name = line.slice(tab + 1);
    return { name, path: path === "" ? name : `${path}/${name}`, kind: KIND[type] ?? "file", size: /^\d+$/.test(size) ? Number(size) : null };
  });
  const order = (e: CodeEntry): number => (e.kind === "dir" ? 0 : 1);
  const entries = [...all].sort((a, b) => order(a) - order(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { kind: "ok", value: { ref: at.ref, sha: at.sha, path, entries: entries.slice(0, TREE_MAX_ENTRIES), truncated: entries.length > TREE_MAX_ENTRIES } };
}

/** One file's text at `ref`, or why it is not shown. */
export function codeFile(opts: GitViewOptions, ref: string, path: string): CodeLookup<CodeFile> {
  if (path === "" || !validCodePath(path)) return { kind: "missing" };
  const at = resolveCodeRef(opts, ref);
  if (at.kind !== "ok") return at;
  const spec = `${at.sha}:${path}`;
  const git = opts.git ?? runGit;
  if (tryGit(git, ["cat-file", "-t", spec], opts.consumerRoot)?.trim() !== "blob") return { kind: "missing" };
  const size = Number(tryGit(git, ["cat-file", "-s", spec], opts.consumerRoot)?.trim());
  if (!Number.isFinite(size)) return { kind: "missing" };
  const base = { ref: at.ref, sha: at.sha, path, size };
  if (size > FILE_VIEW_MAX_BYTES) return { kind: "ok", value: { ...base, withheld: "too_large", text: null } };
  const bytes = readBlob(opts.consumerRoot, spec);
  if (bytes === undefined) return { kind: "missing" };
  if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { kind: "ok", value: { ...base, withheld: "binary", text: null } };
  return { kind: "ok", value: { ...base, withheld: null, text: bytes.toString("utf8") } };
}

function readBlob(cwd: string, spec: string): Buffer | undefined {
  try {
    return execFileSync("git", ["cat-file", "blob", spec], { cwd, timeout: GIT_READ_TIMEOUT_MS, maxBuffer: FILE_VIEW_MAX_BYTES + 1, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    // Gone between the size read and this one, or unreadable: the page says the file is not there, it does not fail.
    return undefined;
  }
}

export type CodeArchiveFormat = "zip" | "bundle";

/**
 * The git command that writes the download to stdout, and its file name: a
 * zip of the code at `sha` under one folder, or a bundle of the default
 * branch with its whole history, which `git clone` reads.
 */
export function codeArchive(format: CodeArchiveFormat, name: string, sha: string, defaultBranch: string): { readonly args: readonly string[]; readonly fileName: string; readonly contentType: string } {
  return format === "zip"
    ? { args: ["archive", "--format=zip", `--prefix=${name}/`, sha], fileName: `${name}-${sha.slice(0, 7)}.zip`, contentType: "application/zip" }
    : { args: ["bundle", "create", "-", `refs/heads/${defaultBranch}`], fileName: `${name}-${sha.slice(0, 7)}.bundle`, contentType: "application/octet-stream" };
}
