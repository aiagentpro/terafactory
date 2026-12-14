// Tickets that change the same code wait for each other (ADR-094).
// A ticket's footprint is the repository paths its own text names that
// exist on the base, and for a ticket already at work every file its branch
// changed. Two footprints overlap on a shared path or one inside the other's
// folder. Deterministic: words matched against the base's tree, no model.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// Local git on the consumer's clone; 30 s covers a cold, large repository.
const GIT_TIMEOUT_MS = 30_000;
// Room for a large repository's file list.
const MAX_TREE_BYTES = 64 * 1024 * 1024;
// A file name a ticket mentions may exist in several places; past this many it names nothing in particular.
const MAX_SAME_NAME = 5;
// A word that may be a path: segments of name characters joined by slashes, or a file name with an extension.
const PATH_WORD = /[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.{}-]+)*\/?/g;
const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z0-9]{1,8}$/;
// Documents a ticket cites as references are read, not changed: they order nothing until a branch changes them.
const REFERENCE = /(^|\/)docs?\/|\.(md|mdx|rst|txt)$/i;

/** The tickets a unit waits for, and the paths they share. */
export interface Overlap {
  readonly on: readonly string[];
  readonly paths: readonly string[];
}

/** The files git tracks at `rev` in `repoRoot`; empty when it cannot be read. */
export function trackedAt(repoRoot: string, rev: string): string[] {
  const r = spawnSync("git", ["ls-tree", "-r", "--name-only", "-z", rev], { cwd: repoRoot, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_TREE_BYTES });
  return r.status === 0 && !r.error ? r.stdout.split("\0").filter(Boolean) : [];
}

/** A tree's files, folders and file names, read once for every ticket of a pass. */
export interface PathIndex {
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
  readonly byName: ReadonlyMap<string, readonly string[]>;
}

export function pathIndex(tree: readonly string[]): PathIndex {
  const dirs = new Set<string>();
  const byName = new Map<string, string[]>();
  for (const f of tree) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    const name = parts.at(-1)!;
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  return { files: new Set(tree), dirs, byName };
}

/** The paths `text` names that exist in the tree: a file, a folder (ending `/`), or a file name found in a few places. */
export function namedPaths(text: string, index: PathIndex): string[] {
  const out = new Set<string>();
  for (const raw of text.match(PATH_WORD) ?? []) {
    const word = raw.replace(/^\.\//, "").replace(/[.,;:]+$/, "");
    const bare = word.replace(/\/+$/, "");
    if (bare === "" || REFERENCE.test(word)) continue;
    if (index.files.has(bare)) out.add(bare);
    else if (index.dirs.has(bare) && (bare.includes("/") || word.endsWith("/"))) out.add(`${bare}/`);
    else if (!bare.includes("/") && FILE_NAME.test(bare)) {
      const found = index.byName.get(bare) ?? [];
      if (found.length <= MAX_SAME_NAME) for (const f of found) out.add(f);
    }
  }
  return [...out].sort();
}

/** The files the branch checked out at `worktree` changed from `base`; none when it has no worktree here. */
export function changedPaths(worktree: string, base: string): string[] {
  if (!existsSync(worktree)) return [];
  const r = spawnSync("git", ["diff", "--name-only", "-z", `${base}...HEAD`], { cwd: worktree, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_TREE_BYTES });
  return r.status === 0 && !r.error ? r.stdout.split("\0").filter(Boolean) : [];
}

const inside = (a: string, b: string): boolean => a === b || (b.endsWith("/") && a.startsWith(b)) || (a.endsWith("/") && b.startsWith(a));

/** The paths two footprints share: a path in both, or one inside the other's folder. */
export function sharedPaths(a: readonly string[], b: readonly string[]): string[] {
  const out = new Set<string>();
  for (const x of a) for (const y of b) if (inside(x, y)) out.add(x.length <= y.length ? x : y);
  return [...out].sort();
}

/**
 * Which ready tickets wait, and on what (ADR-094 points 4 and 5): each waits
 * for a ticket at work it overlaps, then for one ready before it in `ready`
 * that it overlaps. A ticket that only removes code (`removes`) waits for an
 * overlapping one that does not, wherever it stands in the queue.
 */
export function overlapWaits(
  ready: readonly { readonly id: string; readonly paths: readonly string[]; readonly removes: boolean }[],
  atWork: readonly { readonly id: string; readonly paths: readonly string[] }[],
): Map<string, Overlap> {
  const waits = new Map<string, Overlap>();
  // What goes before what removes, keeping the queue's order otherwise.
  const order = [...ready.filter((t) => !t.removes), ...ready.filter((t) => t.removes)];
  const going: { id: string; paths: readonly string[] }[] = [...atWork];
  for (const t of order) {
    const hits = going.map((g) => ({ id: g.id, shared: sharedPaths(t.paths, g.paths) })).filter((h) => h.shared.length > 0);
    if (hits.length > 0) waits.set(t.id, { on: hits.map((h) => h.id), paths: [...new Set(hits.flatMap((h) => h.shared))].sort() });
    else going.push(t);
  }
  return waits;
}
