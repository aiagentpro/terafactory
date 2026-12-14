// (FR-RUN, W4, PRD §7.2, design.md §11.5 step 2): a certified unit
// whose rebase onto a default branch that moved under it conflicts gets one
// bounded attempt by its builder; every gate then runs again on the resolved
// commit, so only a verified resolution merges. Real git, the none adapters,
// a scripted agent; the default branch moves while the agent works, as a
// parallel ticket's merge would move it.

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
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=Teammate", ...args], { cwd, encoding: "utf8" }).stdout.trim();

function project() {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CON-1] Export the helper\n\n## Done\n");
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  writeFileSync(join(f.root, "exports.txt"), "base\n");
  writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace("  max_attempts: 2", "  max_attempts: 3\n  auto_merge: true"));
  git(f.root, "add", "-A");
  git(f.root, "commit", "-q", "-m", "setup");
  return f;
}

/** Builds by changing the line a teammate changes on main meanwhile; then answers the resolution prompt with `resolve`. */
function agent(root: string, resolve: (worktree: string) => void): HarnessClient & { prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  return {
    prompts,
    run: async (u, w, p, d) => {
      prompts.push(readFileSync(p, "utf8"));
      if (prompts.length === 1) {
        writeFileSync(join(w, "built.txt"), "ok\n");
        writeFileSync(join(w, "exports.txt"), "helper\n");
        // A parallel ticket lands on main while this one is built: same line, different change.
        writeFileSync(join(root, "exports.txt"), "other\n");
        git(root, "commit", "-qam", "other ticket merged");
      } else {
        resolve(w);
      }
      return none.run(u, w, p, d);
    },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

function events(root: string, type: string): Record<string, unknown>[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((r) => readEventLog(join(runs, r, "events.jsonl")).filter((e) => e.type === type).map((e) => ({ unit: e.unit_id, ...(e.payload as Record<string, unknown>) })));
}

describe("a rebase conflict between parallel tickets (KT-268)", () => {
  it("gives the builder one attempt naming the conflicted file and both sides, runs every gate again on the resolution, and merges it certified", async () => {
    const f = project();
    try {
      const a = agent(f.root, (w) => writeFileSync(join(w, "exports.txt"), "other\nhelper\n"));
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.deepEqual(dispatched[0]!.kind === "verifying" ? dispatched[0]!.certification : dispatched[0], { kind: "decided", verdict: "CERTIFIED" });
      assert.equal(a.prompts.length, 2, "one build, one resolution");
      assert.match(a.prompts[1]!, /These files contain conflict markers[^]*- exports\.txt/);
      assert.match(a.prompts[1]!, /What main changed:\n\n```diff[^]*\+other/);
      assert.match(a.prompts[1]!, /What your change did:\n\n```diff[^]*\+helper/);
      assert.equal(readFileSync(join(f.root, "exports.txt"), "utf8"), "other\nhelper\n", "main holds both changes");
      assert.match(git(f.root, "log", "--format=%s", "-1"), /^CON-1: Export the helper \(rebased on main, conflicts resolved, attempt 2\)$/);
      const runs = events(f.root, "gate.finished").filter((e) => e["gate_id"] === "command.test_unit").map((e) => e["outcome"]);
      assert.deepEqual(runs, ["PASS", "PASS"], "the check ran on the attempt, then again on the resolved commit");
      assert.equal(events(f.root, "attempt.finished").length, 2, "the resolution is an attempt");
      assert.equal(events(f.root, "merge.merged").length, 1);
    } finally {
      f.cleanup();
    }
  });

  it("halts merge_conflict_unresolvable when the resolution leaves a marker, and leaves the unit's branch as certified", async () => {
    const f = project();
    try {
      const a = agent(f.root, () => undefined);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.deepEqual(dispatched[0]!.kind === "halted" && dispatched[0]!.reason, "merge_conflict_unresolvable");
      assert.equal(readFileSync(join(f.root, "exports.txt"), "utf8"), "other\n", "nothing merged");
      assert.equal(git(f.root, "show", "tera/CON-1:exports.txt"), "helper", "the branch is back at its certified commit");
      assert.deepEqual(events(f.root, "merge.merged"), []);
    } finally {
      f.cleanup();
    }
  });

  it("never merges a resolution that breaks a required check", async () => {
    const f = project();
    try {
      const a = agent(f.root, (w) => {
        writeFileSync(join(w, "exports.txt"), "other\nhelper\n");
        writeFileSync(join(w, "built.txt"), "broken\n");
      });
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: a });
      assert.notEqual(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      assert.deepEqual(events(f.root, "merge.merged"), []);
      assert.equal(readFileSync(join(f.root, "exports.txt"), "utf8"), "other\n");
      const runs = events(f.root, "gate.finished").filter((e) => e["gate_id"] === "command.test_unit").map((e) => e["outcome"]);
      assert.deepEqual(runs, ["PASS", "FAIL"], "the resolved commit failed its check");
    } finally {
      f.cleanup();
    }
  });

  it("merges three parallel tickets that each add to the same file, each certified on top of the others", async () => {
    const f = project();
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [PAR-1] Export one\n- [PAR-2] Export two\n- [PAR-3] Export three\n\n## Done\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  max_concurrent: 1", "  max_concurrent: 3"));
      git(f.root, "commit", "-qam", "three tickets, three at once");
      const none = new NoneHarnessClient();
      const started: string[] = [];
      // Each ticket appends its export to the same last line; a resolution keeps what is on main and adds its own.
      const parallel: HarnessClient = {
        run: async (u, w, p, d) => {
          const prompt = readFileSync(p, "utf8");
          const own = `${u.toLowerCase()}\n`;
          if (prompt.includes("conflict markers")) {
            const kept = readFileSync(join(w, "exports.txt"), "utf8").split("\n").filter((l) => !/^(<{7}|={7}|>{7})/.test(l) && l !== "" && l !== u.toLowerCase());
            writeFileSync(join(w, "exports.txt"), `${kept.join("\n")}\n${own}`);
          } else {
            started.push(u);
            writeFileSync(join(w, "built.txt"), "ok\n");
            writeFileSync(join(w, "exports.txt"), `base\n${own}`);
            // Let every ticket start before any finishes, as parallel builds do.
            while (started.length < 3) await new Promise((r) => setTimeout(r, 20));
          }
          return none.run(u, w, p, d);
        },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: parallel });
      assert.deepEqual(dispatched.map((d) => [d.identifier, d.kind === "verifying" && d.certification.kind === "decided" ? d.certification.verdict : d.kind]), [["PAR-1", "CERTIFIED"], ["PAR-2", "CERTIFIED"], ["PAR-3", "CERTIFIED"]]);
      assert.equal(events(f.root, "merge.merged").length, 3);
      assert.deepEqual(readFileSync(join(f.root, "exports.txt"), "utf8").split("\n").filter((l) => l !== "").sort(), ["base", "par-1", "par-2", "par-3"], "main holds every ticket's export");
    } finally {
      f.cleanup();
    }
  });
});
