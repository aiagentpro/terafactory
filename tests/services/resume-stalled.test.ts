// ADR-097: a unit the platform itself stalled (a pass that ended without
// finishing it, a worker that lost its lease) is resumed by the factory,
// once per run; a second stall waits for a person.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { resumeStalledOnce } from "../../cli/src/services/control.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";
import { eventsOf } from "../stations/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const LOOP = { kind: "system" as const, component: "loop" };

describe("a unit the platform stalled is resumed by the factory, once (ADR-097)", () => {
  it("resumes the first stall and leaves a second for a person", () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [STALL-1] Build it\n\n## Done\n");
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "ready"], { cwd: f.root });
      const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "STALL-1"), deliveryId: "STALL-1", title: "Build it", relationship: { requester: "op", assignees: [] } });
      run.registry.transitionUnit("STALL-1", "planned", { kind: "system", component: "scheduler" });
      run.registry.transitionUnit("STALL-1", "building", { kind: "system", component: "scheduler" });
      run.registry.recordHalt("STALL-1", { code: "stalled", recovery: ["resume"] }, LOOP);
      assert.deepEqual(resumeStalledOnce(f.root), ["STALL-1"]);
      assert.equal(RunRegistry.resume(run.runDir).unit("STALL-1")?.state, "building");
      assert.ok(eventsOf(f.root).some((e) => e.type === "operator_action" && (e.payload as { outcome?: string }).outcome === "resumed by the factory: its own pass had stalled"));
      RunRegistry.resume(run.runDir).recordHalt("STALL-1", { code: "stalled", recovery: ["resume"] }, LOOP);
      assert.deepEqual(resumeStalledOnce(f.root), [], "a second stall waits for a person");
      assert.equal(RunRegistry.resume(run.runDir).unit("STALL-1")?.state, "halted");
    } finally {
      f.cleanup();
    }
  });

  it("never resumes a stop a person made or any other stop", () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [STOP-1] Build it\n\n## Done\n");
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "ready"], { cwd: f.root });
      const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "STOP-1"), deliveryId: "STOP-1", title: "Build it", relationship: { requester: "op", assignees: [] } });
      run.registry.transitionUnit("STOP-1", "planned", { kind: "system", component: "scheduler" });
      run.registry.transitionUnit("STOP-1", "building", { kind: "system", component: "scheduler" });
      run.registry.recordHalt("STOP-1", { code: "operator_stop", recovery: ["resume"] }, LOOP);
      assert.deepEqual(resumeStalledOnce(f.root), []);
    } finally {
      f.cleanup();
    }
  });
});
