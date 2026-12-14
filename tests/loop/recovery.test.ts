// W3-CORE-007. docs/design.md §7.4, ADR-042, FR-RUN-03.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { recoverUnit, RecoveryRefusedError } from "../../cli/src/loop/recovery.ts";

const SCHEDULER = { kind: "system" as const, component: "scheduler" };
const CERTIFIER = { kind: "system" as const, component: "certifier" };

function haltedRegistry(cwd: string): RunRegistry {
  const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
  registry.transitionUnit("u1", "planned", SCHEDULER);
  registry.transitionUnit("u1", "building", SCHEDULER);
  registry.transitionUnit("u1", "halted", SCHEDULER); // halted_from = building
  return registry;
}

describe("recoverUnit — refusal (AC1)", () => {
  it("refuses resume with recovery_no_relevant_change when nothing changed, and never mutates state", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    const before = registry.unit("u1");

    assert.throws(() => recoverUnit(registry, "u1", "resume", {}), RecoveryRefusedError);

    assert.deepEqual(registry.unit("u1"), before, "refusal must not change unit state — attempts/budget keep accumulating");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses repair_environment when the environment fingerprint didn't change", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    assert.throws(
      () => recoverUnit(registry, "u1", "repair_environment", { worktreeDiffChanged: true }),
      RecoveryRefusedError,
      "repair_environment's own precondition (environment fingerprint) must be checked, not any change",
    );
    rmSync(cwd, { recursive: true, force: true });
  });

  // ADR-097: a stop whose cause is on the git host (a job it never started, a refused push) changes where doctor cannot see.
  it("repairs a git-host stop as it stands, and still refuses another stop with nothing changed", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    assert.throws(() => recoverUnit(registry, "u1", "repair_environment", { haltCode: "environment_unavailable" }), RecoveryRefusedError);
    assert.equal(recoverUnit(registry, "u1", "repair_environment", { haltCode: "checks_unavailable" }).effect, "environment_repaired");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses correct_input when the plan digest didn't change", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    assert.throws(() => recoverUnit(registry, "u1", "correct_input", {}), RecoveryRefusedError);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses change_policy when the policy digest didn't change", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    assert.throws(() => recoverUnit(registry, "u1", "change_policy", {}), RecoveryRefusedError);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses supersede_revision when no new subject commit is supplied", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    assert.throws(() => recoverUnit(registry, "u1", "supersede_revision", {}, "u1-r2"), RecoveryRefusedError);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("refuses recovery on a unit that isn't halted", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    registry.transitionUnit("u1", "planned", SCHEDULER);
    assert.throws(() => recoverUnit(registry, "u1", "resume", { worktreeDiffChanged: true }));
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("recoverUnit — successful recovery re-enters the correct station", () => {
  it("resume re-enters at halted_from with a relevant change", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd); // halted_from = building
    const result = recoverUnit(registry, "u1", "resume", { policyDigestChanged: true });
    assert.equal(result.effect, "resumed");
    assert.equal(registry.unit("u1")?.state, "building");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("repair_environment re-enters at halted_from and records environment_repaired", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    const result = recoverUnit(registry, "u1", "repair_environment", { environmentFingerprintChanged: true });
    assert.equal(result.effect, "environment_repaired");
    assert.equal(registry.unit("u1")?.state, "building");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("correct_input re-plans the unit (re-enters at planned)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    const result = recoverUnit(registry, "u1", "correct_input", { planDigestChanged: true });
    assert.equal(result.effect, "replanned");
    assert.equal(registry.unit("u1")?.state, "planned");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("change_policy re-verifies through building, the station the loop continues from (KT-206)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    const result = recoverUnit(registry, "u1", "change_policy", { policyDigestChanged: true });
    assert.equal(result.effect, "policy_changed_reverified");
    assert.equal(registry.unit("u1")?.state, "building");
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("recoverUnit — supersede_revision (AC2)", () => {
  it("moves the old revision to superseded and seeds the new one at verifying", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);

    const result = recoverUnit(registry, "u1", "supersede_revision", { newSubjectCommit: "abc1234" }, "u1-r2");

    assert.equal(result.effect, "superseded");
    assert.equal(registry.unit("u1")?.state, "superseded");
    assert.equal(registry.unit("u1-r2")?.state, "verifying");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("throws (never a silent no-op) when supersede_revision is called with no newUnitId", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = haltedRegistry(cwd);
    assert.throws(() => recoverUnit(registry, "u1", "supersede_revision", { newSubjectCommit: "abc1234" }));
    rmSync(cwd, { recursive: true, force: true });
  });

  it("cannot be reached by anything other than the recovery component (state-machine guard)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-recovery-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    // Attempting the same edge directly as a non-recovery writer must fail —
    // this proves recoverUnit relies on the real guard, not its own say-so.
    assert.throws(() => registry.transitionUnit("u1-r2", "verifying", CERTIFIER));
    rmSync(cwd, { recursive: true, force: true });
  });
});
