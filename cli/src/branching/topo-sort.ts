// Pure topological sort for story dependency graphs.
//
// Implements Kahn's algorithm. Detects cycles. Produces a stable order
// when ties exist (lexicographic on node id). Used by `plan` workflow's
// Phase 6 (dependency graph) and by `build` workflow Step 2 (story
// ordering).
//
// Pure logic, no I/O. Principle D — testable in isolation.

export interface DependencyEdge {
  readonly from: string;
  readonly to: string;
  readonly type: "depends_on" | "file_touch_conflict";
  readonly reason?: string;
  readonly files?: readonly string[];
}

export interface TopoSortResult {
  readonly order: readonly string[];
  readonly cyclesDetected: boolean;
  /** When `cyclesDetected: true`, contains the nodes that could not be ordered. */
  readonly remaining: readonly string[];
}

/**
 * Topological sort. `from -> to` means "from depends on to" — `to` must
 * be ordered first. file_touch_conflict edges are converted to a
 * lexicographic tiebreak: the lower-id story comes first to serialize
 * non-cyclic conflicts deterministically.
 */
export function topoSort(
  nodes: readonly string[],
  edges: readonly DependencyEdge[],
): TopoSortResult {
  // Adjacency: incoming-edge count per node.
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, Set<string>>();
  const all = [...nodes].sort();
  for (const n of all) {
    incoming.set(n, 0);
    outgoing.set(n, new Set());
  }
  for (const edge of edges) {
    if (!incoming.has(edge.from) || !incoming.has(edge.to)) {
      // Edge references unknown node — caller's responsibility; skip.
      continue;
    }
    if (edge.type === "depends_on") {
      // from depends on to → to must come before from
      outgoing.get(edge.to)!.add(edge.from);
      incoming.set(edge.from, incoming.get(edge.from)! + 1);
    } else if (edge.type === "file_touch_conflict") {
      // Lexicographic tiebreak: lower-id wins.
      const [first, second] = [edge.from, edge.to].sort();
      outgoing.get(first!)!.add(second!);
      incoming.set(second!, incoming.get(second!)! + 1);
    }
  }

  // Stable Kahn — pick min-id zero-in-degree node each step.
  const order: string[] = [];
  const ready: string[] = [];
  for (const n of all) {
    if (incoming.get(n) === 0) ready.push(n);
  }
  ready.sort();

  while (ready.length > 0) {
    ready.sort();
    const next = ready.shift()!;
    order.push(next);
    for (const dep of outgoing.get(next)!) {
      const newCount = incoming.get(dep)! - 1;
      incoming.set(dep, newCount);
      if (newCount === 0) ready.push(dep);
    }
  }

  if (order.length === all.length) {
    return { order, cyclesDetected: false, remaining: [] };
  }
  // Cycle detected; remaining nodes have non-zero incoming.
  const remaining = all.filter((n) => (incoming.get(n) ?? 0) > 0);
  return { order, cyclesDetected: true, remaining };
}
