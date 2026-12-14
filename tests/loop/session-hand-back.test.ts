// (ADR-092 point 3, W15): after an agent session in a sandbox where
// it ran as root, the loop has its runner hand the session's files back to
// the loop's user before it commits them, and a package the certified
// session installed is proposed for the project's toolchain. Real git,
// kanban.md and the none adapters, through runOnce, with the local runner
// wrapped to record what the loop asks of it and when.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { localRunner, type Runner } from "../../cli/src/runtime/runner/runner.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { scripted, stationProject, writeFiles } from "../stations/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");

/** The none agent, writing the file the ticket asks for so there is a change to commit and certify. */
function writingAgent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, dg) => {
      writeFileSync(join(w, "built.txt"), "ok\n");
      return none.run(u, w, p, dg);
    },
    resume: (i, p) => none.resume(i, p),
    stop: (i) => none.stop(i),
    events: (i) => none.events(i),
  };
}

describe("the loop hands a root session's files back before it commits them (KT-481)", () => {
  it("reclaims after the session and before the commit, proposes what the certified session installed, and removes the worktree after", async () => {
    const repo = fixtureRepo(PROJECT);
    const steps: string[] = [];
    const git = (cwd: string, ...a: string[]): string => spawnSync("git", a, { cwd, encoding: "utf8" }).stdout.trim();
    const recording = (root: string): Runner => {
      const local = localRunner(root);
      return {
        ...local,
        reclaim(ws, path) {
          steps.push(`reclaim ${path === undefined ? "builder" : "other"}: ${git(ws.path, "status", "--porcelain")} on ${git(ws.path, "log", "-1", "--format=%s")}`);
        },
        installedPackages: () => ["jq", "postgresql-client"],
        destroy(ws) {
          steps.push(`destroy: ${existsSync(ws.path) ? "worktree there" : "gone"}`);
          local.destroy(ws);
        },
      };
    };
    try {
      intake({ consumerRoot: repo.root, sourceKey: trackerSourceKey("kanban", "CERT-1"), deliveryId: "floor-CERT-1", title: "Write built.txt" });
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: writingAgent(), runners: { local: (root) => recording(root) } });
      assert.deepEqual(steps, ["reclaim builder: ?? built.txt on fixture", "destroy: worktree there"], "handed back with the session's file still uncommitted; destroyed after");
      const events = loadFactoryEvents(repo.root).filter((e) => e.unit_id === "CERT-1");
      const proposed = events.filter((e) => e.type === "unit.packages_installed");
      assert.deepEqual(proposed.map((e) => e.payload), [{ packages: ["jq", "postgresql-client"] }], "once, for the certified session");
      assert.ok(events.findIndex((e) => e.type === "unit.packages_installed") > events.findIndex((e) => e.type === "certify.decided" && (e.payload as { verdict: string }).verdict === "CERTIFIED"));
    } finally {
      repo.cleanup();
    }
  });

  it("reclaims the inspector's checkout after its session, while what it wrote is still there to keep", async () => {
    const f = stationProject("## Ready\n- [INS-1] Build it\n  AC-1: given a build, when it finishes, then built.txt says ok (check: command.test_unit).\n\n## Done\n");
    const seen: { path: string; holdout: boolean }[] = [];
    let builderPath = "";
    try {
      await runOnce({
        repoRoot: f.root, terafactoryRoot: REPO_ROOT,
        harness: scripted([writeFiles({ "built.txt": "ok\n" })]),
        inspectorHarness: scripted([writeFiles({ "holdout/AC-1.test.sh": "true\n" })]),
        runners: {
          local: (root) => ({
            ...localRunner(root),
            // A sandbox's wrapper, as the docker runner's: the inspector's session is then the unit's second session.
            launchAt: (_ws, _path, _role, command) => command,
            reclaim(ws, path) {
              builderPath = ws.path;
              if (path !== undefined) seen.push({ path, holdout: existsSync(join(path, "holdout", "AC-1.test.sh")) });
            },
          }),
        },
      });
      assert.ok(seen.length > 0 && seen.every((s) => s.path !== builderPath && s.holdout), JSON.stringify(seen));
    } finally {
      f.cleanup();
    }
  });
});
