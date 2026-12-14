// (FR-LEGACY-13, ADR-104 §2): the factory's own work queue. Work
// started on the floor is queued once, read beside the tracker by every pass,
// built and certified like any ticket, and written back to the queue, never
// to the project's tracker or repository. Real git, the none adapters, runOnce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { enqueue, FACTORY_QUEUE_PATH, queuedIds, WithFactoryQueue } from "../../cli/src/loop/factory-queue.ts";
import { KanbanMdTracker } from "../../cli/src/loop/kanban-tracker.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const WORK = { identifier: "RECOVER-POSTING-abc1234", title: "Recover the business rules of the Posting domain", description: "Recover the rules.\nDomain: Posting", labels: ["reverse"] };

function writingAgent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, dg) => {
      writeFileSync(join(w, `${u}.txt`), "ok\n");
      return none.run(u, w, p, dg);
    },
    resume: (i, p) => none.resume(i, p),
    stop: (i) => none.stop(i),
    events: (i) => none.events(i),
  };
}

describe("the factory's own work queue (KT-629)", () => {
  it("queues work once and reads it beside the tracker, routing each id to the side that holds it", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      assert.equal(enqueue(repo.root, WORK, "Ready"), true);
      assert.equal(enqueue(repo.root, WORK, "Ready"), false, "a second start queues nothing");
      assert.deepEqual([...queuedIds(repo.root)], [WORK.identifier]);
      const both = new WithFactoryQueue(repo.root, new KanbanMdTracker(join(repo.root, "kanban.md")));
      assert.deepEqual((await both.fetchIssuesByStates(["Ready"])).map((i) => i.identifier), ["CERT-1", WORK.identifier]);
      const [queued] = await both.fetchIssuesByIds([WORK.identifier]);
      assert.deepEqual([queued?.labels, queued?.description], [["reverse"], "Recover the rules.\nDomain: Posting"]);
      assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo.root, encoding: "utf8" }).split("\n").filter((l) => l !== "" && !l.includes(".terafactory/runtime/")).join("\n"), "", "the queue is runtime state, never in the repository");
    } finally {
      repo.cleanup();
    }
  });

  it("builds and certifies a queued unit and writes its status back to the queue, not the tracker", async () => {
    const repo = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(repo.root, "kanban.md"), "# Backlog\n\n## Ready\n\n## Done\n");
      writeFileSync(join(repo.root, "WORKFLOW.md"), readFileSync(join(repo.root, "WORKFLOW.md"), "utf8").replace("  terminal_states: [Done]\n", "  terminal_states: [Done]\n  status_map: { certified: Certified }\n"));
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "status map"], { cwd: repo.root });
      enqueue(repo.root, WORK, "Ready");
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: writingAgent() });
      const state = projectFactoryState(loadFactoryEvents(repo.root), { now: new Date() });
      assert.equal(state.units[WORK.identifier]?.state, "certified");
      assert.doesNotMatch(readFileSync(join(repo.root, "kanban.md"), "utf8"), /RECOVER-/, "the project's tracker never hears of it");
      const queue = readFileSync(join(repo.root, FACTORY_QUEUE_PATH), "utf8");
      assert.match(queue, /## Certified\n- \[RECOVER-POSTING-abc1234\]/, "its card moved to the mapped status in the queue");
    } finally {
      repo.cleanup();
    }
  });

});
