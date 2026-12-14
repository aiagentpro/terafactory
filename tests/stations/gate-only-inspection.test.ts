// A ticket proven by gates alone, as a domain's rules recovery is (its
// criteria are legacy.citations and legacy.output_coverage): the inspector
// writes no hidden test, and its session must end cleanly, not fail reading a
// tests folder it never needed. Found recovering a batch system's posting rules.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { scripted, stationProject, writeFiles } from "./helpers.ts";

describe("an inspection of a ticket proven by gates alone", () => {
  it("ends without a hidden test and without failing", async () => {
    const f = stationProject("## Ready\n- [CERT-1] Write built.txt\n  CERT-1-AC-1: given a build, when the checks run, then built.txt says ok (check: command.test_unit).\n\n## Done\n");
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: scripted([writeFiles({ "built.txt": "ok\n" })]), inspectorHarness: scripted([() => undefined]) });
      const runs = join(runtimeDir(f.root), "runs");
      const finished = readdirSync(runs).flatMap((r) => readFileSync(join(runs, r, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; payload: { failure_mode?: string; detail?: string } })).filter((e) => e.type === "inspection.finished");
      assert.ok(finished.length > 0, "the inspector ran");
      for (const e of finished) assert.notEqual(e.payload.failure_mode, "inspection.session_failed", e.payload.detail);
    } finally {
      f.cleanup();
    }
  });
});
