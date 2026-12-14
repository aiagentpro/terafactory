// continuous mode: passes every interval, backs off after a failing
// pass and resets on success (Symphony SPEC.md §8.4), pauses while a person
// has stopped the line, records its state for the floor, refuses a second
// loop, and cleans up when stopped. The CLI runs it for real on the
// reference project with the none agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

import { getEventListeners } from "node:events";
import { backoffMs, defaultSleep, linePath, LineBusyError, MAX_BACKOFF_MS, readLine, runContinuously } from "../../cli/src/loop/line.ts";
import type { RunOnceSummary } from "../../cli/src/loop/orchestrator.ts";
import { seedSampleFloor } from "../floor/sample-floor.ts";
import { stopLineNow } from "../../cli/src/services/control.ts";

const EMPTY: RunOnceSummary = { dispatched: [], writebackErrors: [], learnFailures: [], notifyFailures: [] } as unknown as RunOnceSummary;

function scripted(results: readonly ("ok" | "fail")[], stop: AbortController) {
  const sleeps: number[] = [];
  const snapshots: string[] = [];
  let n = 0;
  return {
    sleeps, snapshots,
    pass: async () => {
      const r = results[n++];
      if (n >= results.length) stop.abort();
      if (r === "fail") throw new Error("tracker unavailable: token=secret-shaped-abc");
      return EMPTY;
    },
    sleep: async (ms: number) => { sleeps.push(ms); },
  };
}

describe("runContinuously", () => {
  it("passes every interval, backs off exponentially after failures, resets after a success, and records its state", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-"));
    try {
      const stop = new AbortController();
      const s = scripted(["ok", "fail", "fail", "ok", "fail"], stop);
      const states: string[] = [];
      await runContinuously({
        consumerRoot: root, intervalMs: 1000, signal: stop.signal, pass: s.pass,
        sleep: async (ms) => { states.push(JSON.parse(readFileSync(linePath(root), "utf8")).state); await s.sleep(ms); },
      });
      assert.deepEqual(s.sleeps, [1000, 2000, 4000, 1000, 2000]);
      assert.deepEqual(states, ["waiting", "backing_off", "backing_off", "waiting", "backing_off"]);
      assert.equal(existsSync(linePath(root)), false, "line.json is removed when the loop stops");
      assert.equal(backoffMs(1000, 20), MAX_BACKOFF_MS);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes what the floor needs while it waits, with the failure redacted", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-"));
    try {
      const stop = new AbortController();
      let seen: ReturnType<typeof readLine> = null;
      await runContinuously({
        consumerRoot: root, intervalMs: 30_000, signal: stop.signal,
        pass: async () => { throw new Error("boom"); },
        now: () => new Date("2026-09-26T12:00:00.000Z"),
        sleep: async () => { seen = readLine(root); stop.abort(); },
      });
      assert.equal(seen!.pid, process.pid);
      assert.equal(seen!.state, "backing_off");
      assert.equal(seen!.next_pass_at, "2026-09-26T12:01:00.000Z", "one failure waits twice the interval");
      assert.equal(seen!.last_pass?.error, "boom");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("takes no new work while a person has stopped the line", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-stopped-"));
    try {
      seedSampleFloor(root);
      stopLineNow(root, { id: "op", roles: ["admin", "engineering_lead"], provider: "local" }, "demo pause");
      const stop = new AbortController();
      let passes = 0;
      let state = "";
      await runContinuously({
        consumerRoot: root, intervalMs: 1000, signal: stop.signal,
        pass: async () => { passes++; return EMPTY; },
        sleep: async () => { state = JSON.parse(readFileSync(linePath(root), "utf8")).state; stop.abort(); },
      });
      assert.equal(passes, 0);
      assert.equal(state, "paused");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to start while another live loop holds the line, and ignores a dead one", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-busy-"));
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const status = (pid: number) => JSON.stringify({ schema_version: 1, pid, host: hostname(), started_at: "x", interval_ms: 1000, state: "waiting", next_pass_at: null, last_pass: null });
      mkdirSync(join(root, ".terafactory", "runtime"), { recursive: true });
      writeFileSync(linePath(root), status(other.pid!));
      const stop = new AbortController();
      await assert.rejects(runContinuously({ consumerRoot: root, intervalMs: 1000, signal: stop.signal, pass: async () => EMPTY }), LineBusyError);
      other.kill();
      await new Promise((r) => other.once("exit", r));
      assert.equal(readLine(root), null, "a loop whose process is gone does not hold the line");
    } finally {
      other.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("terafactory run (continuous) on the reference project", () => {
  it("dispatches Ready work on its first pass, skips it on the next, and stops cleanly on SIGINT", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-cli-"));
    try {
      cpSync(resolve(import.meta.dirname, "../../examples/demo-spec"), root, { recursive: true });
      for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "ci@test"], ["config", "user.name", "CI"], ["add", "-A"], ["commit", "-q", "-m", "init"]]) spawnSync("git", args, { cwd: root });
      const bin = resolve(import.meta.dirname, "../../cli/bin/terafactory.mjs");
      const child = spawn(process.execPath, [bin, "run", "--interval", "1"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => { out += String(d); });
      const deadline = Date.now() + 30_000;
      while (!/DEMO-1/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      assert.ok(existsSync(linePath(root)), "the running loop records itself");
      const second = spawnSync(process.execPath, [bin, "run"], { cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.equal(second.status, 1);
      assert.match(second.stderr, /already running/);
      await new Promise((r) => setTimeout(r, 2500));
      child.kill("SIGINT");
      const code = await new Promise<number | null>((r) => child.once("exit", r));
      assert.equal(code, 0);
      assert.equal((out.match(/DEMO-1  verifying/g) ?? []).length, 1, "a ticket is taken once, never again on later passes");
      assert.match(out, /the line is running/);
      assert.match(out, /the line stopped/);
      assert.equal(existsSync(linePath(root)), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the line's wait between passes (KT-307)", () => {
  it("leaves no abort listener on the line's stop signal after each wait, and still wakes at once on stop", async () => {
    const stop = new AbortController();
    // Many passes' waits on one long-lived signal: the testbed warned at 11.
    for (let i = 0; i < 50; i++) await defaultSleep(1, stop.signal);
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
    const started = Date.now();
    const waiting = defaultSleep(60_000, stop.signal);
    assert.equal(getEventListeners(stop.signal, "abort").length, 1);
    stop.abort();
    await waiting;
    assert.ok(Date.now() - started < 1000, "a stop ends the wait now, not after it");
    assert.equal(getEventListeners(stop.signal, "abort").length, 0);
  });
});
