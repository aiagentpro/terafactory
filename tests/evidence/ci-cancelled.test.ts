// ADR-097: CI runs read as the host means them. A run cancelled for a newer
// one never decides a gate while the newer one is there, a reusable
// workflow's jobs ("caller / inner") answer for the gate that calls them,
// worst first, and a gate whose only run was cancelled stays unproven
// (fail closed, never PASS).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";

import { evaluate } from "../../cli/src/certify/certifier.ts";
import { gateOf } from "../../cli/src/evidence/ci-ingest.ts";
import { gateAnswered } from "../../cli/src/loop/ci-evidence.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE, draft, sequentialIds, tempRepo } from "./helpers.ts";

const now = new Date("2026-09-25T12:00:00.000Z");
const subject = { commit: COMMIT, tree: TREE, base: BASE };
const policy = { ref: "refs/remotes/origin/main:agentic.config.yaml", digest: POLICY_DIGEST, certify: { required_gates: ["ci"], on_inconclusive: "fail" as const, on_not_run: "fail" as const } };

function outcomeOf(runs: readonly { name: string; outcome: "PASS" | "FAIL" | "INCONCLUSIVE"; conclusion: string; at: string }[]): string {
  const repo = tempRepo();
  try {
    const store = new EvidenceStore({ repoRoot: repo, newId: sequentialIds() });
    for (const r of runs) store.write(draft({ gate_id: gateOf(r.name, ["ci"]), outcome: r.outcome, finished_at: r.at, summary: { check_name: r.name, conclusion: r.conclusion } }));
    return evaluate({ store, subject, policy, criteria: [], now }).required[0]!.outcome;
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

describe("CI runs as the host means them (ADR-097)", () => {
  it("names a reusable workflow's jobs for the gate that calls them", () => {
    assert.equal(gateOf("ci / unit", ["ci"]), "ci");
    assert.equal(gateOf("ci", ["ci"]), "ci");
    assert.equal(gateOf("cid", ["ci"]), "cid");
  });

  it("waits while any run of the gate is unfinished, a newer run after a cancelled one included", () => {
    assert.equal(gateAnswered([]), false);
    assert.equal(gateAnswered([{ status: "completed", conclusion: "cancelled" }, { status: "in_progress", conclusion: null }]), false);
    assert.equal(gateAnswered([{ status: "completed", conclusion: "cancelled" }, { status: "completed", conclusion: "success" }]), true);
    assert.equal(gateAnswered([{ status: "completed", conclusion: "cancelled" }]), true, "nothing else to wait on: answered, and unproven");
  });

  it("certifies on a success though a cancelled sibling finished after it", () => {
    assert.equal(outcomeOf([
      { name: "ci", outcome: "PASS", conclusion: "success", at: "2026-09-25T10:00:00.000Z" },
      { name: "ci", outcome: "INCONCLUSIVE", conclusion: "cancelled", at: "2026-09-25T10:05:00.000Z" },
    ]), "PASS");
  });

  it("never passes a gate whose only run was cancelled", () => {
    assert.equal(outcomeOf([{ name: "ci", outcome: "INCONCLUSIVE", conclusion: "cancelled", at: "2026-09-25T10:00:00.000Z" }]), "INCONCLUSIVE");
  });

  it("holds a gate at the worst of its reusable workflow's jobs, each at its latest run", () => {
    assert.equal(outcomeOf([
      { name: "ci / unit", outcome: "PASS", conclusion: "success", at: "2026-09-25T10:00:00.000Z" },
      { name: "ci / lint", outcome: "FAIL", conclusion: "failure", at: "2026-09-25T10:01:00.000Z" },
    ]), "FAIL");
    assert.equal(outcomeOf([
      { name: "ci / unit", outcome: "PASS", conclusion: "success", at: "2026-09-25T10:00:00.000Z" },
      { name: "ci / lint", outcome: "FAIL", conclusion: "failure", at: "2026-09-25T10:01:00.000Z" },
      { name: "ci / lint", outcome: "PASS", conclusion: "success", at: "2026-09-25T10:09:00.000Z" },
    ]), "PASS", "the lint job's re-run stands");
  });
});
