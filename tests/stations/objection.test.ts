// (FR-INSPECT-01, ADR-072 D4): a builder that declines to build to
// the inspector's proofs, because the repository's own rules contradict them,
// puts its objection to the inspector once; the inspector revises its proofs
// and the ticket goes on. In benchmark v2's TR-08 the inspector's proof
// required ties in input order, docs/catalog.md said by name, and the loop
// halted a correct change for a person.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";
import { eventsOf, scripted, stationProject, writeFiles } from "./helpers.ts";

const KANBAN = "## Ready\n- [OBJ-1] Sort the two products\n  AC-1: given cap and tee at the same price, when they are sorted, then sorted.txt lists them as the docs say (check: holdout.acceptance).\n\n## Done\n";
const DOCS = { "docs/order.md": "# Order\n\n- Products at the same price are listed by name, A to Z.\n" };
const REFUSAL = 'schema_version: 2\ncategory: requirements_conflict\nreason: The proof for AC-1 wants tee before cap, but the docs list ties by name.\nquestions:\n  - Which order wins for ties?\nlooked_at:\n  - docs/order.md\nconflicts_with: docs/order.md "listed by name, A to Z"\n';

/** An inspector whose first proof contradicts the docs, and whose proof after an objection follows them. */
function inspector(): HarnessClient & { readonly prompts: string[] } {
  const none = new NoneHarnessClient();
  const prompts: string[] = [];
  const write = (worktree: string, prompt: string) => {
    prompts.push(prompt);
    mkdirSync(join(worktree, "holdout"), { recursive: true });
    const order = prompt.includes("The builder's objection to your proofs") ? "cap,tee" : "tee,cap";
    writeFileSync(join(worktree, "holdout", "AC-1.test.sh"), `grep -qx ${order} sorted.txt\n`);
  };
  let worktree = "";
  return {
    prompts,
    run: async (u, w, p, d) => { worktree = w; write(w, readFileSync(p, "utf8")); return none.run(u, w, p, d); },
    resume: async (i, p) => { write(worktree, readFileSync(p, "utf8")); return none.resume(i, p); },
    stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

const feedbackReasons = (root: string) => eventsOf(root).filter((e) => e.type === "attempt.feedback").map((e) => (e.payload as { reason: string }).reason);

describe("a builder's objection to the inspector's proofs (KT-290)", () => {
  it("goes back to the inspector once, which corrects its proof, and the ticket is certified", async () => {
    const f = stationProject(KANBAN, { files: DOCS });
    try {
      // Builds to the docs, refuses the proof that contradicts them, then builds again.
      const builder = scripted([writeFiles({ "sorted.txt": "cap,tee\n" }), writeFiles({ "cannot-build.yaml": REFUSAL }), writeFiles({ "notes.txt": "built to the revised proof\n" })]);
      const insp = inspector();
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: insp });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "verifying" && unit.certification.kind === "decided" && unit.certification.verdict, "CERTIFIED");
      assert.deepEqual(feedbackReasons(f.root), ["gates_failed", "proofs_revised"]);
      assert.equal(insp.prompts.filter((p) => p.includes("The builder's objection to your proofs")).length, 1, "the inspector is asked once");
      assert.ok(insp.prompts.some((p) => p.includes("> the agent needs an answer (Two requirements contradict each other): The proof for AC-1 wants tee before cap, but the docs list ties by name.")), "with the builder's own reason");
      assert.deepEqual(eventsOf(f.root).filter((e) => e.type === "inspection.finished").map((e) => (e.payload as { result: string }).result), ["written", "written"], "both inspections are on record");
    } finally {
      f.cleanup();
    }
  });

  it("halts ticket_not_buildable when the builder refuses again after the revision", async () => {
    const f = stationProject(KANBAN, { files: DOCS, maxAttempts: 4 });
    try {
      const builder = scripted([writeFiles({ "sorted.txt": "cap,tee\n" }), writeFiles({ "cannot-build.yaml": REFUSAL }), writeFiles({ "cannot-build.yaml": REFUSAL })]);
      const { dispatched } = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: inspector() });
      const unit = dispatched[0]!;
      assert.equal(unit.kind === "halted" && unit.reason, "ticket_not_buildable");
      assert.match(unit.kind === "halted" ? unit.detail : "", /wants tee before cap/);
      assert.deepEqual(feedbackReasons(f.root), ["gates_failed", "proofs_revised"], "one revision, never a second");
    } finally {
      f.cleanup();
    }
  });

  it("sets the proofs it objects to before the inspector, in its workspace, to correct or keep (KT-416)", async () => {
    const f = stationProject(KANBAN, { files: DOCS });
    try {
      const builder = scripted([writeFiles({ "sorted.txt": "cap,tee\n" }), writeFiles({ "cannot-build.yaml": REFUSAL }), writeFiles({ "notes.txt": "built to the revised proof\n" })]);
      const insp = inspector();
      const seen: (string | null)[] = [];
      const run = insp.run.bind(insp);
      const resume = insp.resume.bind(insp);
      let worktree = "";
      const proofIn = (w: string): string | null => (existsSync(join(w, "holdout", "AC-1.test.sh")) ? readFileSync(join(w, "holdout", "AC-1.test.sh"), "utf8") : null);
      insp.run = async (u, w, p, d) => {
        worktree = w;
        seen.push(proofIn(w));
        return run(u, w, p, d);
      };
      // The objection resumes the session that wrote the proofs, in a worktree that holds them again.
      insp.resume = async (i, p) => {
        seen.push(proofIn(worktree));
        return resume(i, p);
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder, inspectorHarness: insp });
      assert.deepEqual(seen, [null, "grep -qx tee,cap sorted.txt\n"], "the first inspection starts from the base; the objection's from the proofs objected to");
      assert.ok(insp.prompts.some((p) => p.includes("Your proofs are in this workspace as you wrote them")));
    } finally {
      f.cleanup();
    }
  });
});
