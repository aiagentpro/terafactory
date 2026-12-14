// (FR-EXEC-01, Symphony SPEC.md §8, design.md §3): the line polls
// on its interval while units are in flight, so a ticket that becomes ready
// starts as soon as a slot is free, not when the pass that was running ends.
// The real loop on the certifiable project (none adapters, kanban.md), with
// an agent that holds each ticket's session until the test lets it go.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runContinuously } from "../../cli/src/loop/line.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { stopLineNow } from "../../cli/src/services/control.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

// The line's poll interval in these tests: short, so a poll comes well within a test's wait.
const POLL_MS = 40;
// A ceiling that catches a line that never does it, not a measure of speed: what the tests assert is the order things happen in.
// A unit certifies in seconds alone and in many times that on a loaded machine (20 copies at once ran past 20 s).
const WAIT_MS = 180_000;

/** An agent whose session for a ticket writes the passing change and then waits until `finish(ticket)`; it records each start. */
function heldAgent(): HarnessClient & { readonly started: string[]; finish: (ticket: string) => void } {
  const none = new NoneHarnessClient();
  const gates = new Map<string, () => void>();
  const opened = new Set<string>();
  const started: string[] = [];
  return {
    started,
    finish: (ticket) => {
      opened.add(ticket);
      gates.get(ticket)?.();
    },
    run: async (unitId, worktree, prompt, digest, signal) => {
      started.push(unitId);
      writeFileSync(join(worktree, "built.txt"), "ok\n");
      if (!opened.has(unitId)) {
        await new Promise<void>((go) => {
          gates.set(unitId, go);
          signal?.addEventListener("abort", () => go(), { once: true });
        });
      }
      return none.run(unitId, worktree, prompt, digest, signal);
    },
    resume: (i, p) => none.resume(i, p),
    stop: (i) => {
      for (const go of gates.values()) go();
      return none.stop(i);
    },
    events: (i) => none.events(i),
  };
}

/** The certifiable project with `ready` tickets in Ready and max_concurrent 2. */
function project(ready: readonly string[]): ReturnType<typeof fixtureRepo> {
  const repo = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
  writeFileSync(join(repo.root, "kanban.md"), `## Ready\n${ready.map((id) => `- [${id}] Write built.txt for ${id}`).join("\n")}\n\n## Done\n`);
  const config = join(repo.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none", "  harness: codex").replace("  max_concurrent: 1", "  max_concurrent: 2"));
  spawnSync("git", ["commit", "-qam", "tickets, two at once"], { cwd: repo.root });
  return repo;
}

/** Puts `id` in Ready, as a person moving its card would. */
function makeReady(root: string, id: string): void {
  const kanban = join(root, "kanban.md");
  writeFileSync(kanban, readFileSync(kanban, "utf8").replace("## Ready\n", `## Ready\n- [${id}] Write built.txt for ${id}\n`));
}

async function until(what: string, holds: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!holds()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, POLL_MS / 2));
  }
}

const unitState = (root: string, id: string): string | undefined => projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[id]?.state;

/** Runs the line on `root` with `agent` until the returned stop is called. */
function line(root: string, agent: HarnessClient): { readonly stop: () => Promise<void> } {
  const abort = new AbortController();
  const running = runContinuously({
    consumerRoot: root, intervalMs: POLL_MS, signal: abort.signal,
    pass: ({ admission, onAdmitted }) => runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient(), admission, onAdmitted }),
  });
  return { stop: async () => { abort.abort(); await running; } };
}

describe("a ticket starts as soon as a slot is free (KT-223)", () => {
  it("starts a ticket made ready while two run as soon as one ends, not when both end (AC1)", async () => {
    const repo = project(["CERT-1", "CERT-2"]);
    const agent = heldAgent();
    const run = line(repo.root, agent);
    try {
      await until("both tickets to start", () => agent.started.length === 2);
      makeReady(repo.root, "CERT-3");
      await new Promise((r) => setTimeout(r, POLL_MS * 6));
      assert.equal(agent.started.includes("CERT-3"), false, "both slots are taken");
      agent.finish("CERT-1");
      await until("CERT-3 to start", () => agent.started.includes("CERT-3"));
      assert.equal(unitState(repo.root, "CERT-2"), "building", "CERT-2 is still running when CERT-3 starts");
      agent.finish("CERT-2");
      agent.finish("CERT-3");
      await until("all three to end", () => ["CERT-1", "CERT-2", "CERT-3"].every((id) => unitState(repo.root, id) === "certified"));
      // The first two start together, in either order; the third only once a slot is free.
      assert.deepEqual([...agent.started.slice(0, 2)].sort(), ["CERT-1", "CERT-2"], "each ticket built once");
      assert.deepEqual(agent.started.slice(2), ["CERT-3"]);
    } finally {
      for (const id of ["CERT-1", "CERT-2", "CERT-3"]) agent.finish(id);
      await run.stop();
      repo.cleanup();
    }
  });

  it("starts a ticket dropped while one runs on the next poll, and never calls the running one stranded (AC2)", async () => {
    const repo = project(["CERT-1"]);
    const agent = heldAgent();
    const run = line(repo.root, agent);
    try {
      await until("CERT-1 to start", () => agent.started.length === 1);
      makeReady(repo.root, "CERT-2");
      await until("CERT-2 to start", () => agent.started.includes("CERT-2"));
      await new Promise((r) => setTimeout(r, POLL_MS * 4));
      assert.equal(unitState(repo.root, "CERT-1"), "building", "later polls leave the unit another pass is working alone");
      agent.finish("CERT-1");
      agent.finish("CERT-2");
      await until("both to be certified", () => unitState(repo.root, "CERT-1") === "certified" && unitState(repo.root, "CERT-2") === "certified");
      assert.deepEqual(agent.started, ["CERT-1", "CERT-2"]);
    } finally {
      agent.finish("CERT-1");
      agent.finish("CERT-2");
      await run.stop();
      repo.cleanup();
    }
  });

  it("takes nothing new once a person stops the line, and stops the unit in flight (AC3)", async () => {
    const repo = project(["CERT-1"]);
    const agent = heldAgent();
    const run = line(repo.root, agent);
    try {
      await until("CERT-1 to start", () => agent.started.length === 1);
      stopLineNow(repo.root, { id: "op", roles: ["admin", "engineering_lead"], provider: "local" }, "rehearsal pause");
      await until("CERT-1 to stop", () => unitState(repo.root, "CERT-1") === "halted");
      makeReady(repo.root, "CERT-2");
      await new Promise((r) => setTimeout(r, POLL_MS * 6));
      assert.deepEqual(agent.started, ["CERT-1"], "nothing is admitted while the line is stopped");
    } finally {
      agent.finish("CERT-1");
      await run.stop();
      repo.cleanup();
    }
  });

  it("learns from each unit as it ends, while others still run (AC4)", async () => {
    const repo = project(["CERT-1", "CERT-2"]);
    const agent = heldAgent();
    const run = line(repo.root, agent);
    try {
      await until("both to start", () => agent.started.length === 2);
      agent.finish("CERT-1");
      const learned = (id: string) => loadFactoryEvents(repo.root).some((e) => e.unit_id === id && e.type === "learn.delta_written");
      await until("CERT-1's lesson", () => learned("CERT-1"));
      assert.equal(unitState(repo.root, "CERT-2"), "building");
      assert.equal(learned("CERT-2"), false, "CERT-2 has not ended, so nothing is learned from it yet");
      agent.finish("CERT-2");
      await until("CERT-2's lesson", () => learned("CERT-2"));
    } finally {
      agent.finish("CERT-1");
      agent.finish("CERT-2");
      await run.stop();
      repo.cleanup();
    }
  });
});
