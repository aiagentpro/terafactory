// W3-CORE-006. docs/design.md §11.6, FR-RUN-02, NFR-CONTROL-01.
// Real spawned child processes throughout (principle I.10).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

import { ProcessRegistry, stopUnit, stopLine } from "../../cli/src/loop/stop.ts";
import { verifyChain, haltLogDir } from "../../cli/src/audit/chain-verifier.ts";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnGraceful(): ReturnType<typeof spawn> {
  // `sleep` exits on the default SIGTERM disposition — a graceful stop.
  return spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
}

function spawnStubborn(): ReturnType<typeof spawn> {
  const script = resolve(import.meta.dirname, "stop-ignore-sigterm-child.mjs");
  return spawn(process.execPath, [script], { detached: true, stdio: "ignore" });
}

const ACTOR = { kind: "operator", id: "test-operator" };

describe("stopUnit — real process groups (FR-RUN-02, NFR-CONTROL-01)", () => {
  it("SIGTERM stops a graceful process quickly, without ever needing SIGKILL", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-stop-"));
    const child = spawnGraceful();
    const registry = new ProcessRegistry();
    registry.register("u1", child.pid!);

    const start = Date.now();
    await stopUnit(registry, cwd, "u1", { actor: ACTOR, reason: "test", traceId: "t1", gracePeriodMs: 5000, pollIntervalMs: 20 });
    const elapsed = Date.now() - start;

    assert.equal(isAlive(child.pid!), false);
    assert.ok(elapsed < 5000, `should not have waited out the full grace period, took ${elapsed}ms`);
    assert.equal(registry.pidsFor("u1").length, 0, "the pid must be unregistered after stop completes");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("escalates to SIGKILL after the grace period when the process ignores SIGTERM", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-stop-"));
    const child = spawnStubborn();
    await new Promise((r) => setTimeout(r, 100)); // let the SIGTERM handler actually attach
    const registry = new ProcessRegistry();
    registry.register("u1", child.pid!);

    await stopUnit(registry, cwd, "u1", { actor: ACTOR, reason: "stubborn test", traceId: "t2", gracePeriodMs: 300, pollIntervalMs: 20 });

    assert.equal(isAlive(child.pid!), false, "SIGKILL must have finished it off after the grace period");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("dispatches SIGTERM to every process group registered for the unit", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-stop-"));
    const childA = spawnGraceful();
    const childB = spawnGraceful();
    const registry = new ProcessRegistry();
    registry.register("u1", childA.pid!);
    registry.register("u1", childB.pid!);

    await stopUnit(registry, cwd, "u1", { actor: ACTOR, reason: "multi", traceId: "t3", gracePeriodMs: 5000, pollIntervalMs: 20 });

    assert.equal(isAlive(childA.pid!), false);
    assert.equal(isAlive(childB.pid!), false);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("records who stopped it and why in a valid, chain-verifiable halt-log entry (AC2)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-stop-"));
    const child = spawnGraceful();
    const registry = new ProcessRegistry();
    registry.register("u1", child.pid!);

    await stopUnit(registry, cwd, "u1", { actor: ACTOR, reason: "operator requested stop", traceId: "t4", gracePeriodMs: 5000, pollIntervalMs: 20 });

    const dir = haltLogDir(cwd);
    const files = readdirSync(dir).filter((f) => f.endsWith(".yaml"));
    assert.equal(files.length, 1);
    const content = readFileSync(join(dir, files[0]!), "utf8");
    assert.match(content, /failure_mode: "operator_stop"/);
    assert.match(content, /actor_kind: "operator"/);
    assert.match(content, /actor_id: "test-operator"/);
    assert.match(content, /reason: "operator requested stop"/);

    const result = verifyChain(cwd);
    assert.equal(result.status, "ok", JSON.stringify(result.breaks));
    rmSync(cwd, { recursive: true, force: true });
  });

  it("still writes a halt-log entry even when no process was actually running", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-stop-"));
    const registry = new ProcessRegistry();
    await stopUnit(registry, cwd, "ghost-unit", { actor: ACTOR, reason: "already gone", traceId: "t5" });
    const files = readdirSync(haltLogDir(cwd)).filter((f) => f.endsWith(".yaml"));
    assert.equal(files.length, 1);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("stopLine — stop the whole line", () => {
  it("stops every registered unit and chains all halt-log entries correctly", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-stop-line-"));
    const registry = new ProcessRegistry();
    const childA = spawnGraceful();
    const childB = spawnGraceful();
    registry.register("u1", childA.pid!);
    registry.register("u2", childB.pid!);

    await stopLine(registry, cwd, { actor: ACTOR, reason: "factory-wide stop", traceId: "t6", gracePeriodMs: 5000, pollIntervalMs: 20 });

    assert.equal(isAlive(childA.pid!), false);
    assert.equal(isAlive(childB.pid!), false);
    assert.equal(registry.allUnitIds().length, 0);

    const result = verifyChain(cwd);
    assert.equal(result.status, "ok", JSON.stringify(result.breaks));
    assert.equal(result.entriesChecked, 2);
    rmSync(cwd, { recursive: true, force: true });
  });
});
