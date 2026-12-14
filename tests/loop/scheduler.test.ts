// W3-RUNNER-008. Pure-logic tests for the dependency-frontier
// scheduler (cli/src/loop/scheduler.ts) against design.md §11.3's
// algorithm, plus a real schema-validation proof that toSchedulerState's
// output actually conforms to the frozen scheduler-state.schema.yaml
// contract (tests/contracts/frontier.test.ts covers the fixture; this
// proves THIS module's output, not just a hand-written example).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { computeSchedule, toSchedulerState, type SchedulableUnit } from "../../cli/src/loop/scheduler.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

function unit(overrides: Partial<SchedulableUnit> & { unitId: string }): SchedulableUnit {
  return {
    state: "planned",
    dependsOn: [],
    predictedFiles: [],
    risk: "low",
    age: 0,
    harness: "codex",
    ...overrides,
  };
}

describe("computeSchedule — dependency frontier (W3-RUNNER-008)", () => {
  it("frontier includes a planned unit with no dependencies", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1" })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.deepEqual(
      output.frontier.map((f) => f.unitId),
      ["KT-1"],
    );
    assert.deepEqual(output.admitted, ["KT-1"]);
  });

  it("excludes a planned unit whose dependency is not yet satisfied", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1", state: "building" }), unit({ unitId: "KT-2", dependsOn: ["KT-1"] })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.deepEqual(
      output.frontier.map((f) => f.unitId),
      [],
    );
  });

  it("includes a planned unit once its dependency reaches verifying", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1", state: "verifying" }), unit({ unitId: "KT-2", dependsOn: ["KT-1"] })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.deepEqual(
      output.frontier.map((f) => f.unitId),
      ["KT-2"],
    );
  });

  it("orders the frontier by topological rank (lexicographic tiebreak with no dependency constraint)", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1" }), unit({ unitId: "KT-3" })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.equal(output.frontier.length, 2);
    assert.equal(output.frontier[0]!.unitId, "KT-1");
    assert.equal(output.frontier[0]!.rank, 0);
    assert.equal(output.frontier[1]!.rank, 1);
  });

  it("orders same-rank units by risk (low before high)", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KAN-HIGH", risk: "high" }), unit({ unitId: "KAN-LOW", risk: "low" })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.deepEqual(
      output.frontier.map((f) => f.unitId),
      ["KAN-LOW", "KAN-HIGH"],
    );
  });

  it("orders same-rank same-risk units by age, oldest first", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KAN-NEW", age: 1 }), unit({ unitId: "KAN-OLD", age: 100 })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.deepEqual(
      output.frontier.map((f) => f.unitId),
      ["KAN-OLD", "KAN-NEW"],
    );
  });

  it("excludes a candidate whose predicted files conflict with an in-flight unit's files", () => {
    const output = computeSchedule({
      units: [
        unit({ unitId: "KT-1", state: "building", predictedFiles: ["src/db/schema.ts"] }),
        unit({ unitId: "KT-2", predictedFiles: ["src/db/schema.ts", "src/other.ts"] }),
      ],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.deepEqual(
      output.frontier.map((f) => f.unitId),
      [],
    );
    assert.equal(output.conflictEdges.length, 1);
    assert.equal(output.conflictEdges[0]!.blockingUnitId, "KT-1");
    assert.equal(output.conflictEdges[0]!.blockedUnitId, "KT-2");
    assert.deepEqual(output.conflictEdges[0]!.files, ["src/db/schema.ts"]);
  });

  it("uses observedFiles over predictedFiles for an in-flight unit's conflict check", () => {
    const output = computeSchedule({
      units: [
        unit({ unitId: "KT-1", state: "building", predictedFiles: ["src/a.ts"], observedFiles: ["src/b.ts"] }),
        unit({ unitId: "KT-2", predictedFiles: ["src/b.ts"] }),
      ],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
    });
    assert.equal(output.conflictEdges.length, 1, "the conflict must be found via observedFiles (src/b.ts), not predictedFiles (src/a.ts)");
  });

  it("does not admit past the per-station WIP limit", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1" }), unit({ unitId: "KT-2" })],
      wipCounts: { perStation: { building: 1 }, perHarness: {} },
      wipLimits: { perStation: { building: 2 } },
    });
    assert.equal(output.frontier.length, 2, "both remain on the frontier");
    assert.deepEqual(output.admitted, ["KT-1"], "only one more fits under the limit");
  });

  it("does not admit past the per-harness WIP limit, but still admits a different harness", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1", harness: "codex" }), unit({ unitId: "KT-2", harness: "claude-code" })],
      wipCounts: { perStation: {}, perHarness: { codex: 1 } },
      wipLimits: { perHarness: { codex: 1 } },
    });
    assert.deepEqual(output.admitted, ["KT-2"]);
  });

  it("respects maxConcurrent as an overall cap", () => {
    const output = computeSchedule({
      units: [unit({ unitId: "KT-1" }), unit({ unitId: "KT-2" }), unit({ unitId: "KT-3" })],
      wipCounts: { perStation: {}, perHarness: {} },
      wipLimits: {},
      maxConcurrent: 2,
    });
    assert.equal(output.admitted.length, 2);
  });
});

describe("toSchedulerState — conforms to the frozen contract (W3-RUNNER-008)", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "scheduler-state.schema.yaml");

  it("a real computeSchedule() result serializes to a schema-valid document", () => {
    const output = computeSchedule({
      units: [
        unit({ unitId: "KT-1", state: "building", predictedFiles: ["src/db/schema.ts"] }),
        unit({ unitId: "KT-2", predictedFiles: ["src/db/schema.ts"] }),
        unit({ unitId: "KT-3" }),
      ],
      wipCounts: { perStation: { building: 1 }, perHarness: { codex: 1 } },
      wipLimits: { perStation: { building: 3 } },
    });
    const state = toSchedulerState("01J9RUN00001", output, { perStation: { building: 1 }, perHarness: { codex: 1 } }, new Date("2026-09-25T10:00:00Z"));
    const ok = validate(state);
    assert.equal(ok, true, JSON.stringify(validate.errors));
    assert.equal(state.conflict_edges.length, 1);
  });

  it("a schedule with no candidates and no conflicts still serializes validly (empty arrays, not omitted fields)", () => {
    const output = computeSchedule({ units: [], wipCounts: { perStation: {}, perHarness: {} }, wipLimits: {} });
    const state = toSchedulerState("01J9RUN00002", output, { perStation: {}, perHarness: {} }, new Date("2026-09-25T10:00:00Z"));
    const ok = validate(state);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});
