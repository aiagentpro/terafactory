// the PR's CI as certification evidence. collectCiEvidence waits,
// bounded, for every non-command required gate to complete on the exact
// commit, then ingests the commit's check runs once — never terafactory's own
// terafactory/certify result. A check that never completes stays missing,
// so the certifier sees it NOT_RUN and fails closed. Real git and the trusted
// policy resolver; a fake git adapter stands in for the host.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { collectCiEvidence, ciGateIds } from "../../cli/src/loop/ci-evidence.ts";
import { resolveTrustedPolicy } from "../../cli/src/certify/policy-ref.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { fixtureRepo } from "../examples/fixture-repo.ts";
import { mergeEvidencePort, type UnitVerificationContext } from "../../cli/src/loop/verify.ts";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const FAKE_ADAPTER_ROOT = resolve(import.meta.dirname, "fixtures");
const WRITER = { kind: "system" as const, component: "verifier" };
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

const run = (name: string, status: string, conclusion: string | null, id: number) => ({
  id, name, head_sha: "HEAD", status, conclusion, started_at: "2026-09-26T10:00:00Z", completed_at: status === "completed" ? "2026-09-26T10:01:00Z" : null,
  details_url: `https://ci.example/${id}`, html_url: null, app: "github-actions",
});

async function setup(sequence: unknown[][], extraEnv: Record<string, string> = {}) {
  const f = fixtureRepo(PROJECT);
  const config = join(f.root, "agentic.config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, ci]"));
  git(f.root, "commit", "-qam", "require ci");
  const policy = await resolveTrustedPolicy({ repoRoot: f.root, policyRef: "main:agentic.config.yaml" });
  const state = mkdtempSync(join(tmpdir(), "tera-ci-evidence-"));
  const registry = RunRegistry.create(join(state, "run"), "unit/U-1", WRITER);
  for (const s of ["planned", "building", "verifying"] as const) registry.transitionUnit("U-1", s, WRITER);
  const commit = git(f.root, "rev-parse", "HEAD");
  const subject = { commit, tree: git(f.root, "rev-parse", "HEAD^{tree}"), base: commit };
  const env = { ...process.env, FAKE_STATE_DIR: state, FAKE_CHECK_RUNS_SEQUENCE: JSON.stringify(sequence), ...extraEnv };
  const collect = (maxPolls = 5) => collectCiEvidence({
    policy, consumerRoot: f.root, repoRoot: f.root, gitHost: "fake", subject, registry, writer: WRITER, unitId: "U-1", attemptNo: 1,
    pollIntervalMs: 1, maxPolls, terafactoryRoot: FAKE_ADAPTER_ROOT, env,
  });
  const cleanup = () => { f.cleanup(); rmSync(state, { recursive: true, force: true }); };
  return { f, policy, registry, collect, cleanup, state };
}

describe("the PR's CI as evidence (KT-135)", () => {
  it("treats every required gate that is not a command gate as a CI check", async () => {
    const s = await setup([[]]);
    try {
      assert.deepEqual(ciGateIds(s.policy), ["ci"]);
    } finally {
      s.cleanup();
    }
  });

  it("never waits on the host for a gate terafactory runs itself: a pack's oracle, test integrity, the holdout (KT-397, ACQA-81)", async () => {
    const s = await setup([[]]);
    try {
      const required = [...s.policy.config.certify.required_gates, "pack.ai-change-management.change_authorized", "test.integrity", "holdout.acceptance", "holdout.rule"];
      const policy = { ...s.policy, config: { ...s.policy.config, certify: { ...s.policy.config.certify, required_gates: required } } };
      assert.deepEqual(ciGateIds(policy), ["ci"]);
    } finally {
      s.cleanup();
    }
  });

  it("waits for the CI check to complete on the commit, then ingests it once and ignores terafactory/certify", async () => {
    const s = await setup([[run("ci", "in_progress", null, 1)], [run("ci", "completed", "success", 1), run("terafactory/certify", "completed", "failure", 2)]]);
    try {
      const result = await s.collect();
      assert.equal(result.kind, "collected");
      if (result.kind !== "collected") return;
      assert.deepEqual(result.missing, []);
      assert.deepEqual(result.records.map((r) => [r.gate_id, r.outcome, r.required]), [["ci", "PASS", true]]);
      assert.equal(readFileSync(join(s.state, "check_runs_calls"), "utf8").trim(), "3", "two polls, then one ingest");
      const stored = new EvidenceStore({ repoRoot: s.f.root, commitCopy: false }).listForUnit("U-1");
      assert.deepEqual(stored.map((r) => r.gate_id), ["ci"]);
      const finished = readEventLog(join(s.state, "run", "events.jsonl")).filter((e) => e.type === "gate.finished");
      assert.deepEqual(finished.map((e) => (e.payload as { gate_id: string; outcome: string }).gate_id), ["ci"]);
    } finally {
      s.cleanup();
    }
  });

  it("gives up after the poll budget and leaves the gate missing, so certification fails closed", async () => {
    const s = await setup([[run("ci", "in_progress", null, 1)]]);
    try {
      const result = await s.collect(2);
      assert.deepEqual(result.kind === "collected" ? [result.missing, result.records.length] : null, [["ci"], 0]);
    } finally {
      s.cleanup();
    }
  });

  it("stops the merge queue typed, naming the check, when the rebased commit's CI has not finished, rather than certifying on the old commit's run (ADR-095)", async () => {
    const s = await setup([[run("ci", "in_progress", null, 1)]]);
    try {
      git(s.f.root, "update-ref", "refs/remotes/origin/tera/U-1", "HEAD");
      const env = { ...process.env, FAKE_STATE_DIR: s.state, FAKE_CHECK_RUNS_SEQUENCE: JSON.stringify([[run("ci", "in_progress", null, 1)]]) };
      const ctx = { policy: s.policy, consumerRoot: s.f.root, worktree: s.f.root, registry: s.registry, unitId: "U-1", attemptsBefore: 0, gateTimeoutMs: 10_000, env } as unknown as UnitVerificationContext;
      const port = mergeEvidencePort(ctx, "old-commit", { gitHost: "fake", branch: "tera/U-1", collect: () => s.collect(2), terafactoryRoot: FAKE_ADAPTER_ROOT });
      const commit = git(s.f.root, "rev-parse", "HEAD");
      const stale = { gate_id: "ci", attempt_no: 1 } as unknown as EvidenceRecord;
      await assert.rejects(port.rerun(stale, { commit, tree: git(s.f.root, "rev-parse", "HEAD^{tree}"), base: commit }), (e: Error & { failure_mode?: string }) =>
        e.failure_mode === "checks_unavailable" && /^ci did not finish on the rebased commit [0-9a-f]{12} within factory\.ci_wait_minutes: once it has, recover with Repair environment/.test(e.message));
    } finally {
      s.cleanup();
    }
  });

  it("maps a failed CI run to a FAIL record", async () => {
    const s = await setup([[run("ci", "completed", "failure", 1)]]);
    try {
      const result = await s.collect();
      assert.deepEqual(result.kind === "collected" ? result.records.map((r) => r.outcome) : null, ["FAIL"]);
    } finally {
      s.cleanup();
    }
  });

  it("reports not_configured for a host without a checks API", async () => {
    const s = await setup([[]], { FAKE_CHECK_RUNS_NOT_CONFIGURED: "1" });
    try {
      assert.deepEqual(await s.collect(), { kind: "not_configured" });
    } finally {
      s.cleanup();
    }
  });
});

describe("one map of who produces each gate (KT-416)", () => {
  it("names the producer of every kind of gate, and the git host for the rest", async () => {
    const { gateProducer } = await import("../../cli/src/loop/gate-producer.ts");
    const s = await setup([[]]);
    try {
      const required = [...s.policy.config.certify.required_gates, "pack.p.oracle", "test.integrity", "holdout.acceptance"];
      const policy = { ...s.policy, config: { ...s.policy.config, certify: { ...s.policy.config.certify, required_gates: required } } };
      assert.deepEqual(["command.test_unit", "ci", "pack.p.oracle", "test.integrity", "holdout.acceptance", "lint-job"].map((g) => gateProducer(policy, g)), ["command", "host", "pack", "integrity", "holdout", "host"]);
    } finally {
      s.cleanup();
    }
  });
});
