// A unit whose certification could not run is stopped at once with a recovery, never left
// reading "verifying, not certified" until a later pass stops it as stalled, which made
// `recover` answer "not stopped" in between.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function agent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("a unit whose certification could not run", () => {
  it("is halted stalled in the pass that built it, with resume as its recovery", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      // A signing provider with no key on the trusted base: the certificate cannot be signed, so certification errors.
      writeFileSync(join(f.root, "agentic.config.yaml"), `${readFileSync(join(f.root, "agentic.config.yaml"), "utf8")}signing:\n  provider: ssh\n  keyring: missing-keyring.json\n`);
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "signing without a key");
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      const d = dispatched[0]!;
      assert.ok(d.kind === "halted" && d.reason === "stalled", JSON.stringify(d));
      assert.match(d.detail, /left verifying with no certification \(.+\); resume it to certify it again/);
      const unit = Object.values(projectFactoryState(loadFactoryEvents(f.root), { now: new Date() }).units)[0]!;
      assert.equal(unit.state, "halted");
      assert.deepEqual(unit.halt?.recovery_actions, ["resume"]);
    } finally {
      f.cleanup();
    }
  });
});
