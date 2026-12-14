import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { topoSort, type DependencyEdge } from "../../cli/src/branching/topo-sort.ts";

describe("topoSort", () => {
  it("returns input order when there are no edges", () => {
    const result = topoSort(["B", "A", "C"], []);
    assert.deepEqual(result.order, ["A", "B", "C"]);
    assert.equal(result.cyclesDetected, false);
  });

  it("orders by depends_on relations", () => {
    const edges: DependencyEdge[] = [
      { from: "B", to: "A", type: "depends_on" },
      { from: "C", to: "B", type: "depends_on" },
    ];
    const result = topoSort(["A", "B", "C"], edges);
    assert.deepEqual(result.order, ["A", "B", "C"]);
  });

  it("serializes file-touch conflicts lexicographically", () => {
    const edges: DependencyEdge[] = [
      { from: "B", to: "A", type: "file_touch_conflict", files: ["src/x.ts"] },
    ];
    const result = topoSort(["A", "B"], edges);
    assert.deepEqual(result.order, ["A", "B"]);
    assert.equal(result.cyclesDetected, false);
  });

  it("detects cycles", () => {
    const edges: DependencyEdge[] = [
      { from: "A", to: "B", type: "depends_on" },
      { from: "B", to: "A", type: "depends_on" },
    ];
    const result = topoSort(["A", "B"], edges);
    assert.equal(result.cyclesDetected, true);
    assert.deepEqual([...result.remaining].sort(), ["A", "B"]);
  });

  it("ignores edges to unknown nodes", () => {
    const edges: DependencyEdge[] = [
      { from: "A", to: "Z", type: "depends_on" }, // Z not in nodes
    ];
    const result = topoSort(["A", "B"], edges);
    assert.deepEqual(result.order, ["A", "B"]);
    assert.equal(result.cyclesDetected, false);
  });

  it("produces stable order on ties (lexicographic)", () => {
    const result = topoSort(["B", "A", "C", "D"], []);
    assert.deepEqual(result.order, ["A", "B", "C", "D"]);
  });
});
