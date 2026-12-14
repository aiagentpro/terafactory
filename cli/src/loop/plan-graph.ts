// Deterministic dependency and conflict graph (W4-PLAN-004, FR-PLAN-03,
// design.md §18.2 "Dependency graph", §11.3). The same unit plan and the
// same repository state always produce the same graph: nodes, edges,
// topological order and — fed to the scheduler — the same frontier.
// Everything order-sensitive is canonicalized (sorted nodes, files and
// edges), predicted-file globs are expanded against the tracked files at
// the given revision (sorted), and the result carries a content digest so
// two builds can be compared byte for byte.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { buildConflictMatrix } from "../branching/file-touch-matrix.ts";
import { topoSort, type DependencyEdge } from "../branching/topo-sort.ts";
import type { SchedulableUnit } from "./scheduler.ts";
import type { UnitPlan } from "../types/generated/unit-plan.ts";

// `git ls-files` on a large repository; 30s bounds it without hanging planning.
const GIT_LS_FILES_TIMEOUT_MS = 30_000;
// git ls-files output for a large monorepo exceeds Node's 1 MiB default.
const GIT_LS_FILES_MAX_BUFFER = 64 * 1024 * 1024;

export interface GraphNode {
  readonly id: string;
  /** Predicted files after glob expansion, sorted. */
  readonly files: readonly string[];
  readonly dependsOn: readonly string[];
  readonly risk: "low" | "medium" | "high";
}

export interface PlanGraph {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly DependencyEdge[];
  readonly topologicalOrder: readonly string[];
  readonly cyclesDetected: boolean;
  /** Nodes that could not be ordered because of a cycle. */
  readonly remaining: readonly string[];
  /** sha256 over the canonical graph — equal digests mean identical graphs. */
  readonly digest: string;
}

export class RepoFilesError extends Error {
  readonly failureMode = "git_error";
  constructor(detail: string) {
    super(`listing tracked files failed: ${detail}`);
    this.name = "RepoFilesError";
  }
}

function hasGlob(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

/** `**` spans directories, `*` and `?` stay within one path segment. */
export function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      const slash = pattern[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Tracked files at `revision` (default HEAD), sorted — the repository state the graph is a function of. */
export function trackedFiles(repoRoot: string, revision = "HEAD"): string[] {
  const r = spawnSync("git", ["ls-tree", "-r", "--name-only", revision], { cwd: repoRoot, encoding: "utf8", timeout: GIT_LS_FILES_TIMEOUT_MS, maxBuffer: GIT_LS_FILES_MAX_BUFFER });
  if (r.status !== 0) throw new RepoFilesError((r.stderr || r.error?.message || `exit ${String(r.status)}`).trim());
  return r.stdout.split("\n").filter((l) => l.length > 0).sort();
}

/**
 * Expands predicted-file patterns against `repoFiles`: a literal path is
 * kept as-is (it may be a file the unit will create); a glob becomes the
 * tracked files it matches, or stays as the pattern when it matches none,
 * so two units predicting the same new area still conflict.
 */
export function expandPredictedFiles(patterns: readonly string[], repoFiles: readonly string[]): string[] {
  const out = new Set<string>();
  for (const pattern of patterns) {
    const normalized = pattern.replace(/^\.\//, "");
    if (!hasGlob(normalized)) {
      out.add(normalized);
      continue;
    }
    const re = globToRegExp(normalized);
    const matches = repoFiles.filter((f) => re.test(f));
    if (matches.length === 0) out.add(normalized);
    for (const m of matches) out.add(m);
  }
  return [...out].sort();
}

function edgeKey(e: DependencyEdge): string {
  return `${e.type}\u0000${e.from}\u0000${e.to}`;
}

/**
 * Builds the unit graph for `plan` against `repoFiles` (use trackedFiles()).
 * Pure given its inputs: children, predicted files and depends_on may come
 * in any order and the graph, order and digest are identical.
 */
export function buildPlanGraph(plan: UnitPlan, repoFiles: readonly string[]): PlanGraph {
  const nodes: GraphNode[] = [...plan.children]
    .map((c) => ({ id: c.ref, files: expandPredictedFiles(c.predicted_files, repoFiles), dependsOn: [...(c.depends_on ?? [])].sort(), risk: c.risk.level }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const dependencyEdges: DependencyEdge[] = nodes.flatMap((n) => n.dependsOn.map((to) => ({ from: n.id, to, type: "depends_on" as const })));
  // A depends_on pair is already ordered; a file conflict between them adds nothing.
  const ordered = new Set(dependencyEdges.map((e) => [e.from, e.to].sort().join("\u0000")));
  const conflictEdges: DependencyEdge[] = buildConflictMatrix(nodes.map((n) => ({ storyKey: n.id, files: n.files })))
    .filter((c) => !ordered.has([c.a, c.b].join("\u0000")))
    .map((c) => ({ from: c.a, to: c.b, type: "file_touch_conflict" as const, files: [...c.sharedFiles].sort() }));
  const edges = [...dependencyEdges, ...conflictEdges].sort((a, b) => (edgeKey(a) < edgeKey(b) ? -1 : edgeKey(a) > edgeKey(b) ? 1 : 0));

  const sorted = topoSort(
    nodes.map((n) => n.id),
    edges,
  );
  const canonical = JSON.stringify({ nodes, edges, order: sorted.order, cycles: sorted.cyclesDetected, remaining: [...sorted.remaining].sort() });
  return {
    nodes,
    edges,
    topologicalOrder: sorted.order,
    cyclesDetected: sorted.cyclesDetected,
    remaining: [...sorted.remaining].sort(),
    digest: `sha256:${createHash("sha256").update(canonical).digest("hex")}`,
  };
}

/** The scheduler's view of the graph: every node `planned`, predicted files from the expansion (§11.3). */
export function toSchedulableUnits(graph: PlanGraph, harness: string): SchedulableUnit[] {
  return graph.nodes.map((n, i) => ({ unitId: n.id, state: "planned", dependsOn: n.dependsOn, predictedFiles: n.files, risk: n.risk, age: graph.nodes.length - i, harness }));
}
