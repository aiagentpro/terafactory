// with no git host and auto-merge on, a unit that reaches verifying
// goes through the local merge queue — rebased onto main, its checks re-run
// if the base moved, certified, and main fast-forwarded to exactly the
// certified commit. Without auto-merge the unit is certified and left on
// its branch. Real git, the none adapters, a scripted agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function agent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); writeFileSync(join(w, `${u}.txt`), `${u}\n`); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

function project(autoMerge: boolean) {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] First\n- [CERT-2] Second\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  if (autoMerge) writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace("  max_attempts: 2", "  max_attempts: 2\n  auto_merge: true"));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

function events(root: string, type: string): Record<string, unknown>[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")).filter((e) => e.type === type).map((e) => ({ unit: e.unit_id, ...(e.payload as Record<string, unknown>) })));
}

describe("local merge for projects without a git host (KT-136)", () => {
  it("certifies each unit and fast-forwards main to exactly its certified commit, in turn", async () => {
    const f = project(true);
    try {
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind, d.kind === "verifying" ? d.certification : null]), [
        ["CERT-1", "verifying", { kind: "decided", verdict: "CERTIFIED" }],
        ["CERT-2", "verifying", { kind: "decided", verdict: "CERTIFIED" }],
      ]);
      const merged = events(f.root, "merge.merged");
      assert.deepEqual(merged.map((m) => m["unit"]), ["CERT-1", "CERT-2"]);
      assert.equal(git(f.root, "rev-parse", "main"), merged[1]!["commit"], "main is exactly the last certified commit");
      assert.equal(readFileSync(join(f.root, "CERT-1.txt"), "utf8"), "CERT-1\n", "the checked-out main followed the fast-forward");
      assert.equal(readFileSync(join(f.root, "CERT-2.txt"), "utf8"), "CERT-2\n");
      assert.match(git(f.root, "log", "--format=%s", "-3"), /CERT-2: Second \(attempt 1\)\nCERT-1: First \(attempt 1\)/);
      for (const d of dispatched) if (d.kind === "verifying") assert.equal(d.merged, merged.find((m) => m["unit"] === d.identifier)!["commit"]);
    } finally {
      f.cleanup();
    }
  });

  it("rebases onto a main that moved meanwhile, re-runs the now-stale check on the rebased commit, then merges", async () => {
    const f = project(true);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] First\n\n## Done\n");
      git(f.root, "commit", "-qam", "one ticket");
      const none = new NoneHarnessClient();
      const moving: HarnessClient = {
        run: async (u, w, p, d) => {
          writeFileSync(join(w, "built.txt"), "ok\n");
          // A teammate lands a change on main while the agent works.
          writeFileSync(join(f.root, "teammate.txt"), "hi\n");
          git(f.root, "add", "teammate.txt");
          git(f.root, "commit", "-q", "-m", "teammate change");
          return none.run(u, w, p, d);
        },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: moving });
      assert.deepEqual(dispatched[0]!.kind === "verifying" ? dispatched[0]!.certification : dispatched[0], { kind: "decided", verdict: "CERTIFIED" });
      assert.deepEqual(events(f.root, "gate.invalidated").map((e) => [e["gate_id"], e["reason"]]), [["command.test_unit", "base_changed"], ["test.integrity", "base_changed"]]);
      const finished = (gate: string) => events(f.root, "gate.finished").filter((e) => e["gate_id"] === gate).map((e) => e["outcome"]);
      assert.deepEqual(finished("command.test_unit"), ["PASS", "PASS"], "the check ran on the attempt, then again on the rebased commit");
      assert.deepEqual(finished("test.integrity"), ["PASS", "PASS"], "and the loop's own integrity check with it");
      assert.equal(git(f.root, "log", "--format=%s", "-2"), "CERT-1: First (attempt 1)\nteammate change", "the unit landed on top of the teammate's change");
    } finally {
      f.cleanup();
    }
  });

  it("leaves main alone without auto-merge: certified, on its branch", async () => {
    const f = project(false);
    try {
      const before = git(f.root, "rev-parse", "main");
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      assert.ok(dispatched.every((d) => d.kind === "verifying" && d.merged === undefined));
      assert.equal(git(f.root, "rev-parse", "main"), before);
      assert.deepEqual(events(f.root, "merge.merged"), []);
    } finally {
      f.cleanup();
    }
  });
});
