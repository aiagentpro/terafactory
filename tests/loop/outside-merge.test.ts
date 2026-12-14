// (FR-RUN, FR-CERT-02, W3/W4): the factory follows a pull request
// merged outside it, by the repository's own automation or a person. On the
// testbed AW-99 was merged by CI although its certification failed; the
// factory never noticed, its ticket stayed open, AW-100 waited on it for
// ever, and a recovery started rebuilding work already on dev.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { pullRequestState } from "../../cli/src/loop/pull-request-state.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { ControlError, recoverNow, type ControlDeps } from "../../cli/src/services/control.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { mergedText } from "../../floor-client/src/components/UnitPage.tsx";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "../stations/helpers.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const NO_DEPS = {} as ControlDeps;
const PROVES = { "holdout/OUT-1-AC-1.test.sh": "grep -qx ok built.txt\n" };
const KANBAN = "## Ready\n- [OUT-1] Say ok\n  OUT-1-AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n- [OUT-2] Follow up\n  Blocked by: OUT-1\n\n## Done\n";
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=p@example.test", "-c", "user.name=Person", ...args], { cwd, encoding: "utf8" });

/** A person merges the unit's branch into the default branch by hand. */
const mergeByHand = (root: string, unitId: string) => assert.equal(git(root, "merge", "-q", "--no-ff", "-m", `merge ${unitId}`, `tera/${unitId}`).status, 0);
const payloads = (root: string, type: string): Record<string, unknown>[] => eventsOf(root).filter((e) => e.type === type).map((e) => ({ unit: e.unit_id, ...(e.payload as Record<string, unknown>) }));

describe("a pull request merged outside the factory (KT-261)", () => {
  it("ends a stopped unit merged by a person as merged, not certified, releases the ticket it blocks on that pass, and refuses to build it again", async () => {
    const f = stationProject(KANBAN, { maxAttempts: 1 });
    try {
      // OUT-1's build is wrong, so it stops uncertified; OUT-2 waits on it.
      const first = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "no\n" })]), inspectorHarness: scripted([writeFiles(PROVES)]) });
      assert.deepEqual(first.dispatched.map((d) => [d.identifier, d.kind]), [["OUT-1", "halted"]]);
      assert.deepEqual(first.waiting, [{ identifier: "OUT-2", blockedBy: ["OUT-1"] }]);

      mergeByHand(f.root, "OUT-1");
      const second = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "next.txt": "ok\n" })]), inspectorHarness: scripted([writeFiles({})]) });
      assert.deepEqual(second.outside, [{ identifier: "OUT-1", kind: "merged", mergedBy: null, certified: false }]);
      const [merged] = payloads(f.root, "unit.merged");
      assert.deepEqual([merged!.unit, merged!["certified"], merged!["verdict"]], ["OUT-1", false, null]);
      assert.ok(second.dispatched.some((d) => d.identifier === "OUT-2" && d.kind !== "skipped"), "the ticket it blocked starts on the same pass");
      assert.deepEqual(second.waiting, []);
      const states = payloads(f.root, "unit.state_changed").filter((p) => p.unit === "OUT-1").map((p) => p["to"]);
      assert.equal(states.at(-1), "superseded", "ended, never certified");
      assert.ok(payloads(f.root, "learn.delta_written").some((p) => p.unit === "OUT-1" && p["terminal_outcome"] === "FAIL"), "the learn step runs on the merge");

      await assert.rejects(recoverNow(f.root, "OUT-1", "resume", OP, NO_DEPS), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.already_merged");
      // On the floor: merged, not certified, never counted among certified changes.
      const state = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() });
      const unit = state.units["OUT-1"]!;
      assert.deepEqual([unit.state, unit.merged?.certified, unit.merged?.factory], ["superseded", false, false]);
      assert.equal((state.recent_certificates ?? []).some((c) => c.unit_id === "OUT-1"), false);
      assert.match(mergedText(unit.merged!), /^Merged outside the factory, without a certificate\. It is on the default branch but was never certified/);
      const third = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({})]), inspectorHarness: scripted([writeFiles({})]) });
      assert.deepEqual(third.outside, [], "found once, recorded once");
    } finally {
      f.cleanup();
    }
  });

  it("keeps a certified unit a person merged certified, and records who merged it", async () => {
    const f = stationProject("## Ready\n- [OUT-1] Say ok\n  OUT-1-AC-1: given a build, when it finishes, then built.txt says ok (check: holdout.acceptance).\n\n## Done\n");
    try {
      const first = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: scripted([writeFiles(PROVES)]) });
      assert.equal(first.dispatched[0]!.kind === "verifying" && first.dispatched[0]!.certification.kind === "decided" && first.dispatched[0]!.certification.verdict, "CERTIFIED");
      mergeByHand(f.root, "OUT-1");
      const second = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({})]) });
      assert.deepEqual(second.outside, [{ identifier: "OUT-1", kind: "merged", mergedBy: null, certified: true }]);
      const states = payloads(f.root, "unit.state_changed").filter((p) => p.unit === "OUT-1").map((p) => p["to"]);
      assert.equal(states.at(-1), "certified");
    } finally {
      f.cleanup();
    }
  });
});

describe("a unit's pull request on the git host (KT-261)", () => {
  const FAKE_BIN = resolve(import.meta.dirname, "..", "adapters", "fixtures", "fake-bin");

  it("reads merged, with who merged it, closed, open, and none opened", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-pr-state-"));
    try {
      const runDir = join(dir, "run");
      const registry = RunRegistry.create(runDir, "tracker:jira:PR-1", { kind: "system", component: "intake" });
      const options = { consumerRoot: dir, runDir, unitId: "PR-1", gitHost: "github", defaultBase: "main", terafactoryRoot: REPO_ROOT };
      assert.deepEqual(await pullRequestState(options), { kind: "none" });
      registry.recordUnitEvent("PR-1", "unit.pr_opened", { pr_number: 15 }, { kind: "system", component: "scheduler" });
      const answer = join(dir, "gh.json");
      const ask = (body: unknown) => {
        writeFileSync(answer, JSON.stringify(body));
        return pullRequestState({ ...options, env: { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_GH_RESPONSE: answer } });
      };
      assert.deepEqual(await ask({ state: "MERGED", mergedBy: { login: "app/github-actions" }, mergeCommit: { oid: "ec42fe7" } }), { kind: "merged", mergedBy: "app/github-actions", mergeCommit: "ec42fe7", prNumber: 15 });
      assert.deepEqual(await ask({ state: "CLOSED", mergedBy: null, mergeCommit: null }), { kind: "closed", prNumber: 15 });
      assert.deepEqual(await ask({ state: "OPEN", mergedBy: null, mergeCommit: null }), { kind: "open" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
