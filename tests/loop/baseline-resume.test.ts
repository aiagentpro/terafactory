// (ADR-067 D2): a unit halted baseline_failing can be resumed once
// the default branch moves past its base, is refused while nothing changed
// or the check is known to fail there still, and is rebased onto the new
// head by the next pass before anything is checked. Real git, the none
// adapters and `runOnce`, as found on the acme-web testbed (AW-11).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { baseAdvance, type BaseAdvance } from "../../cli/src/loop/ci-baseline.ts";
import { rebaseContinued } from "../../cli/src/loop/rebase-continued.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { ControlError, recoverNow } from "../../cli/src/services/control.ts";
import { eventsPath, RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import type { Identity } from "../../cli/src/floor/auth.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const OP: Identity = { id: "op", roles: ["admin", "engineering_lead"], provider: "local" };
const HALTER = { kind: "system" as const, component: "scheduler" };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(cwd: string, file: string, text: string, message: string): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

/** A repository whose unit branch tera/U-1 has one commit on main's first commit. */
function repo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-base-resume-"));
  git(root, "init", "-q", "-b", "main");
  // The adapter's own rebase commits too; CI's runner has no global identity for it.
  git(root, "config", "user.email", "ci@test");
  git(root, "config", "user.name", "CI");
  commit(root, "app.txt", "one\n", "base");
  git(root, "checkout", "-q", "-b", "tera/U-1");
  commit(root, "unit.txt", "the change\n", "unit");
  git(root, "checkout", "-q", "main");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("baseAdvance: has the default branch moved past the unit's base? (KT-202)", () => {
  it("says not moved until main has a commit the unit branched before, then moved with the check unknown locally", async () => {
    const r = repo();
    try {
      const o = { repoRoot: r.root, gitHost: "none", defaultBase: "main", branch: "tera/U-1", gate: "command.typecheck" };
      assert.deepEqual(await baseAdvance(o), { moved: false, detail: "main has not moved since the unit's base" });
      const head = commit(r.root, "app.txt", "fixed\n", "fix the type check");
      assert.deepEqual(await baseAdvance(o), { moved: true, head, gate: "unknown" });
      assert.equal((await baseAdvance({ ...o, branch: "tera/NOPE" })).moved, false);
    } finally {
      r.cleanup();
    }
  });
});

describe("rebaseContinued (KT-202)", () => {
  it("leaves a current branch alone, rebases onto a moved base, and never leaves a conflict mid-rebase", async () => {
    const r = repo();
    try {
      git(r.root, "checkout", "-q", "tera/U-1");
      const o = { worktree: r.root, branch: "tera/U-1", defaultBase: "main", gitHost: "none", terafactoryRoot: REPO_ROOT };
      assert.deepEqual(await rebaseContinued(o), { kind: "current" });
      git(r.root, "checkout", "-q", "main");
      const fixed = commit(r.root, "app.txt", "fixed\n", "fix");
      git(r.root, "checkout", "-q", "tera/U-1");
      const out = await rebaseContinued(o);
      assert.equal(out.kind, "rebased");
      assert.equal(git(r.root, "merge-base", "--is-ancestor", fixed, "HEAD"), "", "the unit now sits on the fixed base");
      git(r.root, "checkout", "-q", "main");
      commit(r.root, "unit.txt", "main's own text\n", "clash");
      git(r.root, "checkout", "-q", "tera/U-1");
      const before = git(r.root, "rev-parse", "HEAD");
      const clash = await rebaseContinued(o);
      assert.equal(clash.kind, "conflict");
      assert.equal(git(r.root, "rev-parse", "HEAD"), before, "the branch is as it was");
      assert.equal(existsSync(join(r.root, ".git", "rebase-merge")) || existsSync(join(r.root, ".git", "rebase-apply")), false);
    } finally {
      r.cleanup();
    }
  });
});

function kanbanRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-base-resume-loop-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n---\nWork on {{ issue.identifier }}: {{ issue.title }}.\n");
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] Build the thing\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "c0");
  return root;
}

/** The none harness, except that its first attempt ends with the unit halted baseline_failing on the check, as a red base does, with the halt recorded as it was before . */
function redBaseOnce(root: string): HarnessClient {
  const inner = new NoneHarnessClient();
  let halted = false;
  return {
    run: async (unitId, worktree, promptPath, digest, signal) => {
      const r = await inner.run(unitId, worktree, promptPath, digest, signal);
      if (!halted) {
        halted = true;
        const runs = spawnSync("ls", [join(runtimeDir(root), "runs")], { encoding: "utf8" }).stdout.trim().split("\n");
        RunRegistry.resume(join(runtimeDir(root), "runs", runs[0]!)).recordHalt(unitId, { code: "baseline_failing", gate: "command.typecheck", recovery: ["change_policy"] }, HALTER);
      }
      return r;
    },
    resume: (id, p, signal) => inner.resume(id, p, signal),
    stop: (id) => inner.stop(id),
    events: (id) => inner.events(id),
    doesNoWork: true,
  };
}

describe("rebaseContinued with a resolver (testbed AW-108)", () => {
  it("gives a conflict to the resolver once, goes on from what it commits, and reports a conflict it leaves", async () => {
    const r = repo();
    try {
      git(r.root, "checkout", "-q", "main");
      const moved = commit(r.root, "unit.txt", "main's own text\n", "clash");
      git(r.root, "checkout", "-q", "tera/U-1");
      const seen: string[] = [];
      const resolved = await rebaseContinued({
        worktree: r.root, branch: "tera/U-1", defaultBase: "main", gitHost: "none", terafactoryRoot: REPO_ROOT,
        resolve: async (c) => {
          seen.push(c.baseSha);
          git(c.worktree, "reset", "-q", "--hard", c.baseSha);
          commit(c.worktree, "unit.txt", "main's own text\nthe change\n", "U-1 (rebased on main, conflicts resolved)");
        },
      });
      assert.equal(resolved.kind, "rebased");
      assert.deepEqual(seen, [moved], "asked once, with the base it is to sit on");
      assert.equal(git(r.root, "merge-base", "--is-ancestor", moved, "HEAD"), "");

      git(r.root, "checkout", "-q", "main");
      commit(r.root, "unit.txt", "main moved again\n", "clash again");
      git(r.root, "checkout", "-q", "tera/U-1");
      const left = await rebaseContinued({ worktree: r.root, branch: "tera/U-1", defaultBase: "main", gitHost: "none", terafactoryRoot: REPO_ROOT, resolve: async () => { throw new Error("conflict markers are still in unit.txt"); } });
      assert.equal(left.kind, "conflict");
      assert.match(left.kind === "conflict" ? left.detail : "", /the attempt to resolve it did not: conflict markers are still in unit\.txt/);
    } finally {
      r.cleanup();
    }
  });
});

describe("resuming a unit halted on a red base (KT-202)", () => {
  const deps = (advance: (unitId: string, gate: string | null) => Promise<BaseAdvance>) =>
    ({ currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => false, baseAdvance: advance });

  it("refuses while the base has not moved or the check still fails on its head, then continues the unit rebased onto the fixed base", async () => {
    const root = kanbanRepo();
    try {
      const harness = redBaseOnce(root);
      const first = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(first.dispatched.map((r) => [r.identifier, r.kind]), [["DEMO-1", "halted"]]);
      const halts = readEventLog(eventsPath(join(runtimeDir(root), "runs", first.dispatched[0]!.runId))).filter((e) => e.type === "unit.halted");
      assert.deepEqual(halts.map((e) => (e.payload as { halt_code: string }).halt_code), ["baseline_failing"]);

      const real = (unitId: string, gate: string | null) => baseAdvance({ repoRoot: root, gitHost: "none", defaultBase: "main", branch: `tera/${unitId}`, gate });
      await assert.rejects(recoverNow(root, "DEMO-1", "resume", OP, deps(real)), (e: unknown) =>
        e instanceof ControlError && e.failure_mode === "recovery_no_relevant_change" && /main has not moved since the unit's base/.test(e.message));

      const fixed = commit(root, "fix.txt", "types fixed\n", "fix the type check on main");
      await assert.rejects(recoverNow(root, "DEMO-1", "resume", OP, deps(async () => ({ moved: true, head: fixed, gate: "fail" }))), (e: unknown) =>
        e instanceof ControlError && /command\.typecheck still fails on the default branch's new head/.test(e.message));

      assert.equal(await recoverNow(root, "DEMO-1", "resume", OP, deps(real)), "resumed", "a halt recorded naming only change_policy takes resume, which the guardrails name now");
      const second = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT, harness });
      assert.deepEqual(second.dispatched.map((r) => [r.identifier, r.kind]), [["DEMO-1", "verifying"]]);
      assert.equal(git(root, "merge-base", "--is-ancestor", fixed, "tera/DEMO-1"), "", "the continued unit was rebased onto the fixed base");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
