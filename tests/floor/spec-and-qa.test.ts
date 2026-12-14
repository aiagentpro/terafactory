// a ticket's text and its AC lines are on record from dispatch, so
// the unit page's Spec & ACs tab and the QA view show what the change is held
// to, and QA sees each criterion's check result. Real loop, none adapters,
// a scripted agent.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { spec } from "../../cli/src/floor/unit-detail.ts";
import { qaView } from "../../cli/src/floor/persona.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

function agent(): HarnessClient {
  const none = new NoneHarnessClient();
  return {
    run: async (u, w, p, d) => { writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("the ticket and its criteria on the floor (KT-154)", () => {
  it("records the ticket text and AC lines at dispatch; QA sees each criterion with its check result", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), [
        "## Ready",
        "- [CERT-1] Build the thing",
        "  Make built.txt say ok.",
        "  CERT-1-AC1: given the project, when the checks run, then built.txt says ok (check: command.test_unit::built says ok).",
        "  CERT-1-AC2: given nothing else, when it ships, then nobody is surprised (check: NOT_ASSESSED).",
        "",
        "## Done",
        "",
      ].join("\n"));
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");

      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent() });
      const unit = dispatched[0]!;
      // A must-have that names no test holds sign-off, so the unit is not certified and halts with a recovery.
      assert.equal(unit.kind === "halted" && unit.reason, "not_certified");

      const runDir = join(runtimeDir(f.root), "runs", unit.kind === "halted" ? unit.runId : "");
      const s = spec(runDir, "CERT-1");
      assert.equal(s.status, "available");
      assert.match(s.description ?? "", /^Build the thing\n\nMake built\.txt say ok\./);
      assert.deepEqual(s.criteria?.map((c) => [c.ac_id, c.check, c.check_ref, c.status]), [
        ["CERT-1-AC1", "command.test_unit", "built says ok", "covered"],
        ["CERT-1-AC2", "NOT_ASSESSED", undefined, "not_assessed"],
      ]);

      const state = projectFactoryState(loadFactoryEvents(f.root), { now: new Date() });
      const qa = qaView(f.root, state, ["qa"], () => ({ relevant: true, own: true, assigned: true }), () => undefined);
      const rows = qa.units.find((u) => u.unit_id === "CERT-1")!.rows;
      // The fixture's tests write no report, so the named test cannot be seen: not PASS on the suite's word.
      assert.deepEqual(rows.map((r) => [r.ac_id, r.check, r.test, r.result, r.detail]), [
        ["CERT-1-AC1", "command.test_unit", "built says ok", "INCONCLUSIVE", "no_test_report"],
        ["CERT-1-AC2", "", undefined, null, undefined],
      ]);
      assert.equal(qa.units.find((u) => u.unit_id === "CERT-1")!.sign_off, "uncovered", "a must-have that names no test holds sign-off");
    } finally {
      f.cleanup();
    }
  });
});
