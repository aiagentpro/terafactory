// wip_limits and runner.max_concurrent hold across every unit the
// line runs, not per ticket. The slots on their own, then five tickets
// through the real loop with max_concurrent 4: an agent that records how
// many of its sessions run at once shows the limits hold, every ticket
// finishes in the pass and is certified on its own (PRD §7.2), and parallel
// units share one repository without a clash.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { LineSlots } from "../../cli/src/loop/slots.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const NO_LIMITS = { perStation: {}, perHarness: {}, perRunner: {} };

describe("LineSlots (KT-218)", () => {
  it("admits up to each limit, says what a claim waits for, and grants waiters in order as slots free", async () => {
    const slots = new LineSlots({ perStation: {}, perHarness: { codex: 2 }, perRunner: { docker: 1 } });
    const a = await slots.acquire({ unitId: "A", harness: "codex", runner: "local" });
    await slots.acquire({ unitId: "B", harness: "codex", runner: "local" });
    const waits: string[] = [];
    const granted: string[] = [];
    const c = slots.acquire({ unitId: "C", harness: "codex", runner: "local" }, (w) => waits.push(`C:${w.limit}:${w.key}:${w.max}`)).then((r) => (granted.push("C"), r));
    const d = slots.acquire({ unitId: "D", harness: "codex", runner: "local" }, (w) => waits.push(`D:${w.limit}`)).then((r) => (granted.push("D"), r));
    await slots.acquire({ unitId: "E", harness: "claude-code", runner: "docker" });
    const f = slots.acquire({ unitId: "F", harness: "claude-code", runner: "docker" }, (w) => waits.push(`F:${w.limit}:${w.key}`));
    assert.deepEqual(waits, ["C:harness:codex:2", "D:harness", "F:runner:docker"]);
    assert.deepEqual([...slots.inFlight].sort(), ["A", "B", "E"]);
    a();
    a();
    await c;
    assert.deepEqual(granted, ["C"], "the first waiter first; giving back twice frees one slot");
    assert.deepEqual([...slots.inFlight].sort(), ["B", "C", "E"]);
    void d;
    void f;
  });

  it("with no limits, never waits; per_station building caps every unit together", async () => {
    const free = new LineSlots(NO_LIMITS);
    for (const id of ["A", "B", "C"]) await free.acquire({ unitId: id, harness: "codex", runner: "local" });
    assert.equal(free.inFlight.length, 3);
    const station = new LineSlots({ ...NO_LIMITS, perStation: { building: 1 } });
    await station.acquire({ unitId: "A", harness: "codex", runner: "local" });
    assert.deepEqual(station.blockedBy({ unitId: "B", harness: "claude-code", runner: "docker" }), { limit: "station", key: "building", max: 1 });
  });
});

// Five tickets in every test below.
const TICKETS = 5;
// A session never waits longer than this for the others it should overlap with: a limit that admits fewer fails on peak, never hangs.
const OVERLAP_WAIT_MS = 30_000;
// Once overlapped, a session stays this long, so a session a broken limit let in too is counted in the peak.
const LINGER_MS = 100;

/**
 * An agent that writes the passing change and holds each session until
 * `overlap` run at once (or every ticket has started), recording the most
 * sessions running at once. Waiting on the others rather than on a clock keeps
 * a slow machine from ending one session before the next starts.
 */
function countingAgent(overlap: number): HarnessClient & { readonly peak: () => number; readonly runs: () => number } {
  const none = new NoneHarnessClient();
  let active = 0;
  let peak = 0;
  let runs = 0;
  const waiting: (() => void)[] = [];
  const releaseIfDue = (): void => {
    if (active >= overlap || runs === TICKETS) for (const go of waiting.splice(0)) go();
  };
  return {
    peak: () => peak,
    runs: () => runs,
    run: async (u, w, p, dg) => {
      active += 1;
      runs += 1;
      peak = Math.max(peak, active);
      writeFileSync(join(w, "built.txt"), "ok\n");
      await new Promise<void>((go) => {
        const timer = setTimeout(go, OVERLAP_WAIT_MS);
        waiting.push(() => { clearTimeout(timer); go(); });
        releaseIfDue();
      });
      await new Promise((r) => setTimeout(r, LINGER_MS));
      active -= 1;
      return none.run(u, w, p, dg);
    },
    resume: (i, p) => none.resume(i, p),
    stop: (i) => none.stop(i),
    events: (i) => none.events(i),
  };
}

/** The certifiable project with five ready tickets, on codex, with `limits` added to its factory block and `extra` at the end. */
function fiveTickets(limits: string, extra = ""): ReturnType<typeof fixtureRepo> {
  const repo = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
  writeFileSync(join(repo.root, "kanban.md"), `## Ready\n${Array.from({ length: TICKETS }, (_, i) => `- [CERT-${i + 1}] Write built.txt ${i + 1}`).join("\n")}\n\n## Done\n`);
  const config = join(repo.root, "agentic.config.yaml");
  writeFileSync(config, `${readFileSync(config, "utf8").replace("  harness: none", "  harness: codex").replace("  max_concurrent: 1\n", `  max_concurrent: 4\n${limits}`)}${extra}`);
  spawnSync("git", ["commit", "-qam", "five tickets, four at once"], { cwd: repo.root });
  return repo;
}

describe("the line holds its limits across tickets (KT-218)", () => {
  it("runs at most two codex sessions at once with per_harness codex 2, and certifies all five in one pass (AC1, AC4)", async () => {
    const repo = fiveTickets("  wip_limits:\n    per_harness: { codex: 2 }\n");
    try {
      const agent = countingAgent(2);
      const { dispatched } = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient() });
      assert.equal(agent.peak(), 2, "never more than two sessions at once");
      assert.equal(agent.runs(), 5);
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind === "verifying" ? d.certification : d.kind]), [1, 2, 3, 4, 5].map((n) => [`CERT-${n}`, { kind: "decided", verdict: "CERTIFIED" }]), "each certified on its own");
      // Five units' branches and worktrees in one repository at once, none lost.
      const branches = spawnSync("git", ["branch", "--list", "tera/*"], { cwd: repo.root, encoding: "utf8" }).stdout.split("\n").map((b) => b.trim()).filter(Boolean);
      assert.equal(branches.length, 5);
    } finally {
      repo.cleanup();
    }
  });

  it("admits one local unit at a time with runner.max_concurrent local 1 (AC2)", async () => {
    const repo = fiveTickets("", "runner:\n  max_concurrent: { local: 1 }\n");
    try {
      const agent = countingAgent(1);
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent, inspectorHarness: new NoneHarnessClient() });
      assert.deepEqual([agent.peak(), agent.runs()], [1, 5]);
    } finally {
      repo.cleanup();
    }
  });

  it("caps building units of any agent with per_station building 3 (AC3), and runs four at once with no limit", async () => {
    const capped = fiveTickets("  wip_limits:\n    per_station: { building: 3 }\n");
    const open = fiveTickets("");
    try {
      const a = countingAgent(3);
      await runOnce({ repoRoot: capped.root, terafactoryRoot: REPO_ROOT, harness: a, inspectorHarness: new NoneHarnessClient() });
      assert.equal(a.peak(), 3);
      const b = countingAgent(4);
      await runOnce({ repoRoot: open.root, terafactoryRoot: REPO_ROOT, harness: b, inspectorHarness: new NoneHarnessClient() });
      assert.equal(b.peak(), 4, "max_concurrent alone: four at once");
    } finally {
      capped.cleanup();
      open.cleanup();
    }
  });
});
