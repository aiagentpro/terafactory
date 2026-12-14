// the floor shows where each waiting ticket stands. The loop
// records unit.waiting (its place in line, a blocker, a fix, a free slot)
// only when it changes; the read model carries it while the unit is queued
// or planned; the card says it in words, or that the line is stopped.
// Real git, kanban.md, a scripted agent, through runOnce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { boardView, ordinal, queueText, waitingFull, waitingText } from "../../floor-client/src/board.ts";
import { h } from "preact";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import { Card } from "../../floor-client/src/components/Board.tsx";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

describe("what a waiting ticket's card says (KT-222)", () => {
  it("says next, its place and who is ahead, a blocker, a fix, and a free slot", () => {
    assert.equal(waitingText({ reason: "queued", position: 1, ahead: [] }), "Next in line");
    assert.equal(waitingText({ reason: "queued", position: 3, ahead: ["AW-12", "AW-13"] }), "3rd in line, after AW-12, AW-13");
    assert.equal(waitingText({ reason: "queued", position: 6, ahead: ["A-1", "A-2", "A-3", "A-4", "A-5"] }), "6th in line, after A-1, A-2, A-3 and 2 more");
    assert.equal(waitingText({ reason: "fix", on: ["AW-98"] }), "Waits for AW-98: a check it needs fails on the default branch");
    assert.equal(waitingText({ reason: "overlap", on: ["ACQA-17"], paths: ["extractor/"] }), "Waits for ACQA-17: both change extractor/", "KT-505");
    assert.equal(waitingText({ reason: "blocker", on: ["AW-4"] }), "Waits for AW-4 to finish first");
    assert.equal(waitingText({ reason: "slot", on: ["codex"] }), "Next as soon as codex has a free slot");
    assert.equal(waitingText(undefined), null);
    assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd"]);
  });

  it("says when the ticket it waits for is stopped and needs a person, on its card and its page (QA, 2026-10-28)", () => {
    const units = { "AW-4": { state: "halted" }, "AW-5": { state: "building" } } as never;
    assert.equal(waitingFull({ reason: "blocker", on: ["AW-4"] }, units), "Waits for AW-4 to finish first. AW-4 is stopped and needs a person first");
    assert.equal(waitingFull({ reason: "blocker", on: ["AW-5"] }, units), "Waits for AW-5 to finish first", "a blocker still at work needs no one");
    assert.equal(waitingFull({ reason: "queued", position: 2, ahead: ["AW-4"] }, units), "2nd in line, after AW-4", "a place in line is not a blocker");
    const unit = { run_id: "r1", state: "queued", station: "Planned", waiting: { reason: "blocker", on: ["AW-4"] } };
    const sections = Object.fromEntries(["report", "spec", "gates", "inspection", "timeline", "transcript", "instructions", "diff", "evidence", "halt_log", "plan", "memory"].map((x) => [x, { status: "not_recorded" }]));
    const html = renderToString(h(UnitPage, { detail: { schema_version: 1, unit_id: "AW-6", run_id: "r1", source: null, unit, sections } as never, units }));
    assert.match(html, /Not started yet\. Waits for AW-4 to finish first\. AW-4 is stopped and needs a person first\./);
  });

  it("says the line is stopped on a card still waiting to start, and routing only once it has started", () => {
    const base = { unitId: "AW-13", source: null, title: null, station: "Planned" as const, agent: null, routing: null, inspector: null, attempts: 0, costUsd: 0, tokens: 0, checks: [], signed: false, certificateId: null, blockedBy: [], prNumber: null, halt: null, heldReasons: [], activity: null, agentOutput: [], planProgress: null };
    const queued = { ...base, queued: true, waiting: "Next in line" };
    assert.match(renderToString(<Card card={queued} />), />Next in line</);
    assert.match(renderToString(<Card card={queued} lineStopped />), />The line is stopped: press Start to build it</);
    assert.match(renderToString(<Card card={{ ...queued, waiting: null }} />), />Waiting for the line's next pass</);
    assert.match(renderToString(<Card card={{ ...base, station: "Building" }} lineStopped />), />Routing: not recorded yet</, "a started unit is not waiting");
  });

  it("on the platform, says the ticket waits for a worker, which ticket holds it, and its place, never the loop's next pass (KT-345)", () => {
    const fleet = { running: ["PAY-1063"], queued: ["PAY-1062", "PAY-1064", "PAY-1065"] };
    const card = (unitId: string, waiting: string | null = null, waitingFor: "queued" | "blocker" | "fix" | "slot" | null = null) => ({ unitId, waiting, waitingFor });
    assert.equal(queueText(card("PAY-1062"), false, fleet), "Next when a worker is free (working on PAY-1063)");
    assert.equal(queueText(card("PAY-1065", "Next in line", "queued"), false, fleet), "3rd in line for a worker, after PAY-1062, PAY-1064", "the worker queue, not a pass's stale place in line");
    assert.equal(queueText(card("PAY-1062"), false, { running: [], queued: ["PAY-1062"] }), "Next when a worker is free", "workers busy with another project's tickets");
    assert.equal(queueText(card("PAY-1063", "Next in line", "queued"), false, fleet), "A worker has picked it up: starting");
    assert.equal(queueText(card("PAY-1063", "Next as soon as codex has a free slot", "slot"), false, fleet), "Next as soon as codex has a free slot");
    assert.equal(queueText(card("PAY-1064", "Waits for PAY-9 to finish first", "blocker"), false, fleet), "Waits for PAY-9 to finish first", "a blocker is the reason, whatever the queue");
    assert.equal(queueText(card("PAY-1062"), true, fleet), "The line is stopped: press Start to build it");
    assert.equal(queueText(card("PAY-2000"), false, fleet), "Waiting for the line's next pass", "not queued yet: the next poll takes it");
    assert.equal(queueText(card("AW-1", "2nd in line, after AW-0", "queued"), false), "2nd in line, after AW-0", "a local line keeps its own words");
  });

  it("on the platform, says the next ticket waits for the host's memory or CPU when the workers hold it for want of room (KT-465)", () => {
    const fleet = { running: ["PAY-1063"], queued: ["PAY-1062", "PAY-1064"] };
    const card = (unitId: string) => ({ unitId, waiting: null, waitingFor: null });
    assert.equal(queueText(card("PAY-1062"), false, { ...fleet, held: "memory" }), "Next when the host has memory free (working on PAY-1063)");
    assert.equal(queueText(card("PAY-1062"), false, { ...fleet, held: "load" }), "Next when the host's CPUs are less busy (working on PAY-1063)");
    assert.equal(queueText(card("PAY-1062"), false, { running: [], queued: ["PAY-1062"], held: "memory" }), "Next when the host has memory free", "the host busy with another project's tickets");
    assert.equal(queueText(card("PAY-1064"), false, { ...fleet, held: "memory" }), "2nd in line for a worker, after PAY-1062", "only the next one waits on the host; the rest wait their turn");
    assert.equal(queueText(card("PAY-1062"), true, { ...fleet, held: "memory" }), "The line is stopped: press Start to build it");
  });

  it("says a queued ticket's criteria are drafted and it waits only for a worker (KT-466)", () => {
    const fleet = { running: ["PAY-1063"], queued: ["PAY-1062", "PAY-1064"] };
    const drafted = (unitId: string) => ({ unitId, waiting: null, waitingFor: null, criteriaDrafted: true });
    assert.equal(queueText(drafted("PAY-1062"), false, fleet), "Criteria drafted; next when a worker is free (working on PAY-1063)");
    assert.equal(queueText(drafted("PAY-1064"), false, fleet), "Criteria drafted; 2nd in line for a worker, after PAY-1062");
    assert.equal(queueText(drafted("PAY-1063"), false, fleet), "A worker has picked it up: starting", "started: nothing left to say about its criteria");
    assert.equal(queueText(drafted("PAY-1062"), true, fleet), "The line is stopped: press Start to build it", "a stopped line is the reason, drafted or not");
    assert.equal(queueText({ ...drafted("PAY-1064"), criteriaDrafted: false }, false, fleet), "2nd in line for a worker, after PAY-1062", "criteria written by a person, or none yet: the queue alone");
  });
});

/** An agent that, on its first session, reads what the floor shows for the other tickets while it works. */
function peekingAgent(root: string): HarnessClient & { readonly seen: () => Record<string, string | null> } {
  const none = new NoneHarnessClient();
  let seen: Record<string, string | null> = {};
  return {
    seen: () => seen,
    run: async (u, w, p, dg) => {
      if (Object.keys(seen).length === 0) {
        const board = boardView(projectFactoryState(loadFactoryEvents(root), { now: new Date() }));
        seen = Object.fromEntries(board.columns.flatMap((c) => c.cards).filter((c) => c.unitId !== u).map((c) => [c.unitId, c.waiting ?? null]));
      }
      writeFileSync(join(w, "built.txt"), "ok\n");
      return none.run(u, w, p, dg);
    },
    resume: (i, p) => none.resume(i, p),
    stop: (i) => none.stop(i),
    events: (i) => none.events(i),
  };
}

const waitingEvents = (root: string, unit: string) => loadFactoryEvents(root).filter((e) => e.type === "unit.waiting" && e.unit_id === unit).map((e) => e.payload);

describe("the loop says where each ticket stands (KT-222)", () => {
  it("shows the second ticket next and the third after it while the first builds, and clears it once each starts (AC1, AC4)", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(repo.root, "kanban.md"), "## Ready\n- [CERT-1] One\n- [CERT-2] Two\n- [CERT-3] Three\n\n## Done\n");
      spawnSync("git", ["commit", "-qam", "three tickets"], { cwd: repo.root });
      // Taken in from the floor before the pass, so each has a card while it waits.
      for (const key of ["CERT-1", "CERT-2", "CERT-3"]) intake({ consumerRoot: repo.root, sourceKey: trackerSourceKey("kanban", key), deliveryId: `floor-${key}`, title: key });
      const agent = peekingAgent(repo.root);
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.deepEqual(agent.seen(), { "CERT-2": "Next in line", "CERT-3": "2nd in line, after CERT-2" });
      const state = projectFactoryState(loadFactoryEvents(repo.root), { now: new Date() });
      for (const key of ["CERT-1", "CERT-2", "CERT-3"]) assert.equal(state.units[key]?.waiting, undefined, `${key} started, so waits for nothing`);
    } finally {
      repo.cleanup();
    }
  });

  it("says a ticket waits on its blocker, recorded once, not on every pass (AC2)", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(repo.root, "kanban.md"), "## Ready\n- [CERT-2] Two\n  Blocked by: CERT-1\n\n## Backlog\n- [CERT-1] One\n\n## Done\n");
      spawnSync("git", ["commit", "-qam", "a blocked ticket"], { cwd: repo.root });
      intake({ consumerRoot: repo.root, sourceKey: trackerSourceKey("kanban", "CERT-2"), deliveryId: "floor", title: "Two" });
      for (let pass = 0; pass < 3; pass++) await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: peekingAgent(repo.root) });
      assert.deepEqual(waitingEvents(repo.root, "CERT-2"), [{ reason: "blocker", on: ["CERT-1"] }], "three passes, one record");
      const board = boardView(projectFactoryState(loadFactoryEvents(repo.root), { now: new Date() }));
      assert.equal(board.columns.flatMap((c) => c.cards).find((c) => c.unitId === "CERT-2")?.waiting, "Waits for CERT-1 to finish first");
      assert.ok(readFileSync(join(repo.root, "kanban.md"), "utf8").includes("Blocked by: CERT-1"));
    } finally {
      repo.cleanup();
    }
  });
});
