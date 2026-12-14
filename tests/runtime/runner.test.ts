// (FR-RUNNER-01, ADR-057, design.md §11.7, cli/src/runtime/runner/
// CONTRACT.md): the local runner. Each unit's session runs in its own
// worktree on its own branch; the workspace is destroyed when the unit's pass
// ends, on every path, unless policy retains a halted one; a unit a recovery
// continues keeps its commits; a runner kind this loop cannot provide HALTs
// the unit with runner_policy_unsupported instead of running it locally. The
// conformance suite runs one fixture unit through every shipped runner kind.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { localRunner, runnerFor, runnerKindFor, RunnerUnsupportedError, type Runner, type RunnerKind } from "../../cli/src/runtime/runner/runner.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { SHIPPED_RUNNERS } from "../../cli/src/runtime/runner/shipped.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, haltLogCodes, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

/** Every runner kind this package ships, with how to make one for a repository (the conformance suite runs each). */
const SHIPPED: Readonly<Partial<Record<RunnerKind, (repoRoot: string) => Runner>>> = { local: localRunner };

function writesBuilt(content = "ok\n"): HarnessClient & { worktrees: string[] } {
  const none = new NoneHarnessClient();
  const worktrees: string[] = [];
  return {
    worktrees,
    run: async (unitId, w, promptPath, digest) => {
      worktrees.push(w);
      writeFileSync(join(w, "built.txt"), content);
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => none.resume(id, promptPath),
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

describe("runner conformance (KT-88)", () => {
  for (const [kind, make] of Object.entries(SHIPPED) as [RunnerKind, (r: string) => Runner][]) {
    it(`${kind}: prepares the unit's own branch, collects its diff, and destroys the workspace but not the branch`, () => {
      const f = fixtureRepo(PROJECT);
      try {
        const runner = make(f.root);
        const ws = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
        assert.deepEqual([ws.kind, ws.branch, ws.resumed], [kind, "tera/CERT-1", false]);
        assert.equal(git(ws.path, "branch", "--show-current"), "tera/CERT-1");
        writeFileSync(join(ws.path, "built.txt"), "ok\n");
        git(ws.path, "add", "built.txt");
        git(ws.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "build");
        const { diff, branchState } = runner.collect(ws);
        assert.match(diff, /\+\+\+ b\/built\.txt\n@@ -0,0 \+1 @@\n\+ok/);
        assert.equal(branchState.ahead, 1);
        runner.destroy(ws);
        runner.destroy(ws);
        assert.equal(existsSync(ws.path), false, "destroyed, and destroying twice is harmless");
        assert.equal(git(f.root, "rev-parse", "tera/CERT-1"), branchState.head, "the branch and its commit survive");

        // A unit a recovery continues gets its branch back; a fresh one starts at the base again.
        const again = runner.prepare("CERT-1", "main", "tera/CERT-1", true);
        assert.equal(again.resumed, true);
        assert.equal(readFileSync(join(again.path, "built.txt"), "utf8"), "ok\n");
        runner.destroy(again);
        const fresh = runner.prepare("CERT-1", "main", "tera/CERT-1", false);
        assert.equal(existsSync(join(fresh.path, "built.txt")), false);
        assert.equal(git(fresh.path, "rev-parse", "HEAD"), git(f.root, "rev-parse", "main"));
        runner.destroy(fresh);
      } finally {
        f.cleanup();
      }
    });
  }
});

describe("the local runner in the loop (KT-88)", () => {
  it("runs the session in the unit's own worktree, records the runner in provenance, and destroys the worktree after a certified pass", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      const agent = writesBuilt();
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.equal(dispatched[0]!.kind, "verifying");
      assert.equal(agent.worktrees[0], join(runtimeDir(f.root), "worktrees", "CERT-1"));
      assert.equal(existsSync(agent.worktrees[0]!), false);
      assert.equal(git(f.root, "worktree", "list").split("\n").length, 1, "no worktree outlives the pass");
      assert.match(git(f.root, "show", "tera/CERT-1:built.txt"), /^ok$/);
      const runs = join(runtimeDir(f.root), "runs");
      const record = readdirSync(runs).flatMap((r) => {
        const d = join(runs, r, "attempts", "CERT-1", "1");
        return existsSync(d) ? readdirSync(d).filter((x) => x.startsWith("provenance-attempt-")).map((x) => JSON.parse(readFileSync(join(d, x), "utf8")) as { runner: { kind: string; environment_id: string } }) : [];
      })[0]!;
      assert.equal(record.runner.kind, "local");
      assert.ok(record.runner.environment_id);
    } finally {
      f.cleanup();
    }
  });

  it("destroys a halted unit's worktree too, unless runner.retain_halted keeps it for inspection", async () => {
    const failing = (): HarnessClient => ({ ...new NoneHarnessClient(), run: async () => { throw Object.assign(new Error("agent exited"), { failure_mode: "harness_unavailable" }); }, resume: async () => { throw new Error("no"); }, stop: async () => {}, events: async function* () {} });
    for (const retain of [false, true]) {
      const f = fixtureRepo(PROJECT);
      try {
        if (retain) {
          writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8") + "runner:\n  retain_halted: true\n");
          git(f.root, "commit", "-qam", "retain");
        }
        const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: failing() });
        assert.equal(dispatched[0]!.kind, "halted");
        assert.equal(existsSync(join(runtimeDir(f.root), "worktrees", "CERT-1")), retain, retain ? "kept by explicit policy" : "destroyed on the failure path");
      } finally {
        f.cleanup();
      }
    }
  });

  it("HALTs runner_policy_unsupported for a runner kind this loop cannot provide, never running it locally", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "agentic.config.yaml"), readFileSync(join(f.root, "agentic.config.yaml"), "utf8").replace("  harness: none\n", "  harness: none\n  runner: kubernetes\n"));
      git(f.root, "commit", "-qam", "kubernetes");
      const agent = writesBuilt();
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const unit = dispatched[0]!;
      assert.equal(unit.kind, "halted");
      if (unit.kind === "halted") assert.equal(unit.reason, "runner_policy_unsupported");
      assert.deepEqual(haltLogCodes(f.root), ["runner_policy_unsupported"]);
      assert.deepEqual(agent.worktrees, [], "the agent never ran");
      assert.equal(existsSync(join(runtimeDir(f.root), "worktrees", "CERT-1")), false);
    } finally {
      f.cleanup();
    }
  });

  it("selects the runner by ticket class, and refuses a kind with no runner", () => {
    const runner = { by_ticket_class: { untrusted: "docker" }, max_concurrent: {}, retain_halted: false, docker: { env: [], egress: [] }, github_actions: { workflow: "terafactory-session.yml" }, kubernetes: { namespace: "terafactory", egress_cidrs: [] }, fargate: { subnets: [], security_groups: [], prefix: "terafactory" } };
    assert.equal(runnerKindFor("local", runner, "untrusted"), "docker");
    assert.equal(runnerKindFor("local", runner, "default"), "local");
    assert.throws(() => runnerFor("fargate", "/nowhere", runner, SHIPPED_RUNNERS, process.env, { turnTimeoutMs: 1 }), (err: unknown) => err instanceof RunnerUnsupportedError && err.failure_mode === "runner_policy_unsupported" && /fargate/.test(err.message));
    assert.equal(runnerFor("local", "/nowhere", runner, SHIPPED_RUNNERS, process.env, { turnTimeoutMs: 1 }).kind, "local");
  });
});
