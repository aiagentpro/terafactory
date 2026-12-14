// (FR-INSPECT-01, ADR-072 D4): a hidden proof that fails the same way
// on two attempts, with the builder's change moving in between, is put to the
// inspector once before another builder attempt is spent. On QA's ACQA-124 the
// inspector's proof for AC-2 expected the wrong value; the builder's correct
// code failed it twice, and the proof was fixed only when the builder declined
// to build on its last attempt. A corrected proof runs on the same commit.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [REP-1] Sort the two products\n  AC-1: given cap and tee at the same price, when they are sorted, then sorted.txt lists them by name, A to Z (check: holdout.acceptance).\n\n## Done\n";
const RECHECK = "A proof of yours failed the same way twice";

/** An inspector whose first proof expects the wrong order, and whose proof after a recheck expects the ticket's (or keeps it). */
function inspector(corrects: boolean): HarnessClient & { readonly prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  const write = (worktree: string, prompt: string) => {
    prompts.push(prompt);
    mkdirSync(join(worktree, "holdout"), { recursive: true });
    writeFileSync(join(worktree, "holdout", "AC-1.test.sh"), `grep -qx ${corrects && prompt.includes(RECHECK) ? "cap,tee" : "tee,cap"} sorted.txt\n`);
  };
  let worktree = "";
  return {
    prompts,
    run: async (u, w, p, d) => { worktree = w; write(w, readFileSync(p, "utf8")); return none.run(u, w, p, d); },
    resume: async (i, p) => { write(worktree, readFileSync(p, "utf8")); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

const feedback = (root: string) => eventsOf(root).filter((e) => e.type === "attempt.feedback").map((e) => e.payload as { reason: string; text: string });
const inspections = (root: string) => eventsOf(root).filter((e) => e.type === "inspection.finished").map((e) => (e.payload as { objection?: string }).objection ?? "first");

describe("a proof that fails the same way twice is rechecked before another builder attempt (KT-485)", () => {
  it("is corrected by the inspector and run on the same commit, and the ticket is certified without a third attempt", async () => {
    const f = stationProject(KANBAN);
    try {
      // Right the first time; the second attempt, told the proof failed, changes something else and the proof fails as before.
      const builder = scripted([writeFiles({ "sorted.txt": "cap,tee\n" }), writeFiles({ "notes.txt": "the order is by name, as the ticket says\n" }), writeFiles({ "never.txt": "x\n" })]);
      const insp = inspector(true);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: insp });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      assert.deepEqual(feedback(f.root).map((e) => e.reason), ["gates_failed"], "the builder heard of the proof once, before the recheck");
      assert.equal(insp.prompts.filter((p) => p.includes(RECHECK)).length, 1, "the inspector is asked once");
      assert.deepEqual(inspections(f.root), ["first", "repeated"], "the recheck is on record");
    } finally {
      f.cleanup();
    }
  });

  it("tells the builder the proof was rechecked and stands when the inspector keeps it", async () => {
    const f = stationProject(KANBAN, { maxAttempts: 3 });
    try {
      const builder = scripted([writeFiles({ "sorted.txt": "cap,tee\n" }), writeFiles({ "notes.txt": "by name\n" }), writeFiles({ "sorted.txt": "tee,cap\n" })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector(false) });
      assert.equal(dispatched[0]!.kind === "verifying" && dispatched[0]!.certification.kind === "decided" && dispatched[0]!.certification.verdict, "CERTIFIED");
      const told = feedback(f.root);
      assert.deepEqual(told.map((e) => e.reason), ["gates_failed", "gates_failed"]);
      assert.match(told[1]!.text, /worked this failing proof through against the ticket after it failed the same way twice, and kept it/);
      assert.deepEqual(inspections(f.root), ["first", "repeated"]);
    } finally {
      f.cleanup();
    }
  });
});
