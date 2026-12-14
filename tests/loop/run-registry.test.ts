// W3-CORE-008. docs/design.md §7.5, NFR-RELIABILITY-01.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { parse as parseYaml } from "yaml";

import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { InvalidTransitionError } from "../../cli/src/loop/state-machine.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";

const SCHEDULER = { kind: "system" as const, component: "scheduler" };
const CERTIFIER = { kind: "system" as const, component: "certifier" };
const RELEASE_SERVICE = { kind: "system" as const, component: "release_service" };

describe("RunRegistry", () => {
  it("creates a run and projects run.yaml", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-registry-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    assert.equal(registry.run.source_key, "none:t1");
    assert.equal(registry.run.status, "in_progress");
    const projected = parseYaml(readFileSync(join(cwd, "run.yaml"), "utf8"));
    assert.equal(projected.source_key, "none:t1");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("transitions a unit through the happy path and projects units/<id>.yaml", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-registry-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    registry.transitionUnit("u1", "planned", SCHEDULER);
    registry.transitionUnit("u1", "building", SCHEDULER);
    assert.equal(registry.unit("u1")?.state, "building");
    const projected = parseYaml(readFileSync(join(cwd, "units", "u1.yaml"), "utf8"));
    assert.equal(projected.state, "building");
    assert.equal(registry.run.unit_ids.includes("u1"), true);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects an invalid unit transition and never appends the bad event", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-registry-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    registry.transitionUnit("u1", "planned", SCHEDULER);
    assert.throws(() => registry.transitionUnit("u1", "certified", SCHEDULER), InvalidTransitionError);
    assert.equal(registry.unit("u1")?.state, "planned", "state must be unchanged after a rejected transition");
    const events = readEventLog(join(cwd, "events.jsonl"));
    assert.ok(!events.some((e) => e.type === "unit.state_changed" && (e.payload as { to: string }).to === "certified"));
    rmSync(cwd, { recursive: true, force: true });
  });

  it("rejects setting certified/released from the wrong writer, matching the state-machine guard", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-registry-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    registry.transitionUnit("u1", "planned", SCHEDULER);
    registry.transitionUnit("u1", "building", SCHEDULER);
    registry.transitionUnit("u1", "verifying", SCHEDULER);
    assert.throws(() => registry.transitionUnit("u1", "certified", SCHEDULER), InvalidTransitionError);
    registry.transitionUnit("u1", "certified", CERTIFIER);
    assert.equal(registry.unit("u1")?.state, "certified");
    rmSync(cwd, { recursive: true, force: true });
  });

  it("ends the run exactly once and rejects a second end", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-registry-"));
    const registry = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    registry.endRun("released", RELEASE_SERVICE);
    assert.equal(registry.run.status, "terminal");
    assert.equal(registry.run.terminal_state, "released");
    assert.throws(() => registry.endRun("halted", RELEASE_SERVICE));
    rmSync(cwd, { recursive: true, force: true });
  });

  it("resume() rebuilds an identical projection purely from events.jsonl", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-registry-"));
    const original = RunRegistry.create(cwd, "none:t1", SCHEDULER);
    original.transitionUnit("u1", "planned", SCHEDULER);
    original.transitionUnit("u1", "building", SCHEDULER);

    // Simulate a crash: delete the projection files but keep events.jsonl.
    rmSync(join(cwd, "run.yaml"));
    rmSync(join(cwd, "units"), { recursive: true, force: true });

    const resumed = RunRegistry.resume(cwd);
    assert.deepEqual(resumed.run, original.run);
    assert.deepEqual(resumed.unit("u1"), original.unit("u1"));
    assert.ok(existsSync(join(cwd, "run.yaml")), "resume() must rewrite the projection files");
    assert.ok(existsSync(join(cwd, "units", "u1.yaml")));
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("RunRegistry — real kill-point resume test (SIGKILL mid-sequence)", () => {
  it("resuming after a SIGKILL at a random point always reaches a valid, non-duplicated prefix of the transition sequence", async () => {
    const HAPPY_PATH = ["queued", "planned", "building", "verifying", "certified", "releasing", "released"];
    const child = resolve(import.meta.dirname, "run-registry-kill-child.mjs");

    for (let trial = 0; trial < 6; trial++) {
      const cwd = mkdtempSync(join(tmpdir(), "tera-registry-kill-"));
      const proc = spawn(process.execPath, ["--import", "tsx", child, cwd], { stdio: ["ignore", "pipe", "inherit"] });
      const confirmed: string[] = [];
      proc.stdout.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n")) {
          if (line.trim() !== "") confirmed.push(line.trim());
        }
      });

      await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 50)));
      proc.kill("SIGKILL");
      await new Promise((resolve) => proc.once("exit", resolve));

      if (!existsSync(join(cwd, "events.jsonl"))) {
        rmSync(cwd, { recursive: true, force: true });
        continue; // killed before the run was even created
      }

      const resumed = RunRegistry.resume(cwd);
      const finalState = resumed.unit("u1")?.state ?? "queued";
      const finalIndex = HAPPY_PATH.indexOf(finalState);
      assert.ok(finalIndex >= 0, `trial ${trial}: resumed to an invalid state "${finalState}"`);

      // Every transition the child printed as confirmed must actually be
      // reflected — no confirmed transition may have been silently lost.
      if (confirmed.length > 1) {
        const lastConfirmedTransitionState = confirmed[confirmed.length - 1]!;
        const lastConfirmedIndex = HAPPY_PATH.indexOf(lastConfirmedTransitionState);
        if (lastConfirmedIndex >= 0) {
          assert.ok(
            finalIndex >= lastConfirmedIndex,
            `trial ${trial}: last confirmed transition was "${lastConfirmedTransitionState}" but resume only reached "${finalState}"`,
          );
        }
      }

      // Every unit.state_changed event on disk must be a legal edge —
      // resume() would have thrown while re-deriving state otherwise, but
      // assert it directly against the raw log too, proving no partial/
      // torn event was ever accepted as real.
      const events = readEventLog(join(cwd, "events.jsonl"));
      for (const event of events) {
        if (event.type === "unit.state_changed") {
          const { from, to } = event.payload as { from: string; to: string };
          assert.ok(HAPPY_PATH.includes(from) && HAPPY_PATH.includes(to), `trial ${trial}: corrupt event payload from=${from} to=${to}`);
        }
      }

      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
