// ADR-097 (QA tera-demo-boutique #2): a unit stopped for want of what a later release of the
// factory fixed was refused Repair environment, since terafactory doctor failed on things
// unrelated to the stop. A stop records the build that made it; a release since is a repair.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { recoverNow, type ControlDeps } from "../../cli/src/services/control.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";
import { eventsOf } from "../stations/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const UNHEALTHY = { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => false } satisfies ControlDeps;
const BUILD_A = `sha256:${"a".repeat(64)}`;
const BUILD_B = `sha256:${"b".repeat(64)}`;

function stoppedOn(build: string): { root: string; cleanup: () => void } {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [REL-1] Build it\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "ready"], { cwd: f.root });
  const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "REL-1"), deliveryId: "REL-1", title: "Build it", relationship: { requester: "op", assignees: [] } });
  run.registry.transitionUnit("REL-1", "planned", { kind: "system", component: "scheduler" });
  run.registry.transitionUnit("REL-1", "building", { kind: "system", component: "scheduler" });
  process.env["TERA_FACTORY_BUILD"] = build;
  run.registry.recordHalt("REL-1", { code: "environment_unavailable", recovery: ["repair_environment"] }, { kind: "system", component: "loop" });
  return { root: f.root, cleanup: f.cleanup };
}

describe("Repair environment after a release of the factory (ADR-097)", () => {
  it("records on the stop the build that made it", () => {
    const f = stoppedOn(BUILD_A);
    try {
      const halted = eventsOf(f.root).find((e) => e.type === "unit.halted");
      assert.equal((halted?.payload as { factory_build?: string }).factory_build, BUILD_A);
    } finally {
      delete process.env["TERA_FACTORY_BUILD"];
      f.cleanup();
    }
  });

  it("repairs on a new release though terafactory doctor still fails, and refuses on the same one", async () => {
    const f = stoppedOn(BUILD_A);
    try {
      await assert.rejects(() => recoverNow(f.root, "REL-1", "repair_environment", OP, UNHEALTHY), (e: unknown) => (e as { failure_mode?: string }).failure_mode === "recovery_no_relevant_change" && /same release/.test((e as Error).message));
      process.env["TERA_FACTORY_BUILD"] = BUILD_B;
      assert.equal(await recoverNow(f.root, "REL-1", "repair_environment", OP, UNHEALTHY), "environment_repaired");
    } finally {
      delete process.env["TERA_FACTORY_BUILD"];
      f.cleanup();
    }
  });

  it("repairs on a healthy environment as before, and on a doctor that throws, refuses", async () => {
    const f = stoppedOn(BUILD_A);
    try {
      await assert.rejects(() => recoverNow(f.root, "REL-1", "repair_environment", OP, { ...UNHEALTHY, environmentHealthy: async () => { throw new Error("credentials unreadable"); } }));
      assert.equal(await recoverNow(f.root, "REL-1", "repair_environment", OP, { ...UNHEALTHY, environmentHealthy: async () => true }), "environment_repaired");
    } finally {
      delete process.env["TERA_FACTORY_BUILD"];
      f.cleanup();
    }
  });

  // ADR-097 (QA #12-#14): stuck on a pull request whose CI GitHub never started, the units stopped no_progress.
  it("repairs a no_progress stop on the pull request's own CI, and not one on the project's local checks", async () => {
    for (const [reason, repaired] of [["checks_failed", true], ["gates_failed", false]] as const) {
      const f = fixtureRepo(PROJECT);
      try {
        writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [NP-1] Build it\n\n## Done\n");
        spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-qam", "ready"], { cwd: f.root });
        const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "NP-1"), deliveryId: "NP-1", title: "Build it", relationship: { requester: "op", assignees: [] } });
        run.registry.transitionUnit("NP-1", "planned", { kind: "system", component: "scheduler" });
        run.registry.transitionUnit("NP-1", "building", { kind: "system", component: "scheduler" });
        run.registry.recordUnitEvent("NP-1", "attempt.feedback", { reason, next_attempt_no: 2, text: "code-tests failed" }, { kind: "system", component: "loop" }, 1);
        run.registry.recordHalt("NP-1", { code: "no_progress", recovery: ["correct_input", "change_policy"] }, { kind: "system", component: "loop" });
        const attempt = recoverNow(f.root, "NP-1", "repair_environment", OP, UNHEALTHY);
        if (repaired) assert.equal(await attempt, "environment_repaired", reason);
        else await assert.rejects(attempt, (e: unknown) => (e as { failure_mode?: string }).failure_mode === "recovery_no_relevant_change", reason);
      } finally {
        f.cleanup();
      }
    }
  });
});
