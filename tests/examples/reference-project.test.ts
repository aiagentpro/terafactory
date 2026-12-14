// W4-PLAN-006, NFR-INSTALL-01. examples/demo-spec runs the whole
// loop — tracker: none (kanban.md), git_host: none, harness: none — with no
// external account, from a fresh checkout.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "./fixture-repo.ts";

// No credentials of any kind reach the account-free run.
function accountFreeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/(TOKEN|KEY|SECRET|PASSWORD|JIRA|LINEAR|GH_|GITHUB)/i.test(k)));
}

describe("account-free reference project (examples/demo-spec)", () => {
  it("the loop completes with no external account: every ticket taken to verifying and learned from", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/demo-spec"));
    try {
      const summary = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, env: accountFreeEnv() });

      assert.deepEqual(
        summary.dispatched.map((r) => [r.identifier, r.kind]),
        [
          ["DEMO-1", "verifying"],
        ],
      );
      // The none agent changes nothing: no checks run and nothing is certified, and the result says why.
      for (const r of summary.dispatched) if (r.kind === "verifying") assert.deepEqual(r.certification, { kind: "skipped", failure_mode: "certify.no_work", detail: "the none agent changes nothing, so there is nothing to certify" });
      assert.equal(existsSync(join(repo.root, ".terafactory", "evidence")), false);
      assert.deepEqual(haltLogCodes(repo.root), []);
      for (const r of summary.dispatched) {
        const runDir = join(runtimeDir(repo.root), "runs", r.runId);
        assert.ok(existsSync(join(runDir, "attempts", r.identifier, "1", "prompt.md")));
        assert.ok(existsSync(join(runDir, "budget", "run.yaml")));
        // The unit's branch stays; its workspace does not outlive the pass (runner contract rule 3).
        assert.equal(spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/tera/${r.identifier}`], { cwd: repo.root, encoding: "utf8" }).status, 0);
        assert.equal(existsSync(join(runtimeDir(repo.root), "worktrees", r.identifier)), false);
      }
      // The none agent builds nothing, so the lesson is NOT_RUN, never a PASS.
      assert.match(readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8"), /Outcome: NOT_RUN/);
      for (const r of summary.dispatched) {
        const status = readFileSync(join(repo.root, ".terafactory", "artifacts", "tracker", "status", `${r.identifier}.md`), "utf8");
        assert.match(status, new RegExp(`^terafactory status · ${r.identifier}\n`), "the ticket's status was written back");
        assert.match(status, /Station: Testing/);
        assert.match(status, new RegExp(r.runId));
      }
      assert.deepEqual(summary.writebackErrors, []);
      const prompt = readFileSync(join(runtimeDir(repo.root), "runs", summary.dispatched[0]!.runId, "attempts", "DEMO-1", "1", "prompt.md"), "utf8");
      assert.match(prompt, /You are working on DEMO-1: Define the TODO item model/);
      assert.match(prompt, /Implement the item schema in PRD FR-7/, "the ticket's description reaches the agent");
      // The loop owns commits, pushes and pull requests (ADR-062): the only mention of them the agent sees is the rule against doing them itself.
      const mentions = prompt.replace(/\s+/g, " ").split(/(?<=\.)\s/).filter((sentence) => /\bpush\b|pull request|\bPR\b/i.test(sentence));
      assert.deepEqual(mentions, ["Never commit, push or open a pull request yourself."], "the agent is never told to push or open PRs");
    } finally {
      repo.cleanup();
    }
  });

  it("a second pass is idempotent: already-dispatched tickets are skipped, no second run", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/demo-spec"));
    try {
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, env: accountFreeEnv() });
      const second = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, env: accountFreeEnv() });
      assert.deepEqual(second.dispatched.map((r) => r.kind), ["skipped"]);
      assert.equal(readdirSync(join(runtimeDir(repo.root), "runs")).length, 1);
    } finally {
      repo.cleanup();
    }
  });
});
