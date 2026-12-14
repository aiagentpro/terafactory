// W2-CERT-008, FR-CERT-01..03, design.md §9.4 step 5 — the
// certification service end to end on real git: `terafactory certify`,
// its exit codes, and the merge queue's CertifierPort over a real run
// registry.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { certifySubject, createCertifierPort, CERTIFIER_WRITER } from "../../cli/src/certify/certify.ts";
import { policyDigestOf } from "../../cli/src/certify/policy-ref.ts";
import { serializeCertificate } from "../../cli/src/certify/certificate.ts";
import { describeReason, runCertifyCommand } from "../../cli/src/cli/certify.ts";
import type { DecisionReason } from "../../cli/src/certify/decision-table.ts";
import { EvidenceStore } from "../../cli/src/evidence/store.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import type { GateOutcome } from "../../cli/src/types/generated/vocabulary.ts";
import { draft } from "../evidence/helpers.ts";
import { commitFile, git, originClone, policyYaml } from "./git-fixture.ts";

const MAIN_POLICY = policyYaml(["test.unit"]);

/** A PR clone whose HEAD commit has `outcome` evidence for test.unit, bound to the trusted policy. */
function fixture(outcome: GateOutcome | null, finishedAt = new Date()) {
  const f = originClone(MAIN_POLICY);
  const head = commitFile(f.clone, "src/feature.ts", "export const x = 1;\n", "feature");
  const tree = git(f.clone, "rev-parse", "HEAD^{tree}");
  const subject = { commit: head, tree, base: f.mainCommit };
  if (outcome) {
    new EvidenceStore({ repoRoot: f.clone }).write(draft({
      gate_id: "test.unit",
      outcome,
      subject,
      producer: { ...draft().producer, policy_digest: policyDigestOf(MAIN_POLICY) },
      started_at: finishedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
    }));
  }
  return { ...f, head, tree, subject };
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (err.push(s), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

describe("certifySubject", () => {
  it("certifies HEAD from persisted evidence under the remote default branch's policy and writes the certificate", async () => {
    const f = fixture("PASS");
    try {
      const result = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      const c = result.certificate;
      assert.equal(c.verdict, "CERTIFIED");
      assert.deepEqual({ commit: c.subject.commit, tree: c.subject.tree, base: c.subject.base }, f.subject);
      assert.equal(c.policy.ref, "refs/remotes/origin/main:agentic.config.yaml");
      assert.equal(c.policy.digest, policyDigestOf(MAIN_POLICY));
      assert.equal(readFileSync(result.paths.certificate, "utf8"), serializeCertificate(c));
      assert.ok(existsSync(result.paths.statement));
    } finally {
      f.cleanup();
    }
  });

  it("ignores a policy the change rewrote for itself: its evidence is bound to the trusted digest, the rest is not usable", async () => {
    const f = fixture(null);
    try {
      const weakened = policyYaml(["lint"]);
      commitFile(f.clone, "agentic.config.yaml", weakened, "PR swaps required gates for one it passes");
      const head = git(f.clone, "rev-parse", "HEAD");
      const tree = git(f.clone, "rev-parse", "HEAD^{tree}");
      new EvidenceStore({ repoRoot: f.clone }).write(draft({
        gate_id: "lint",
        subject: { commit: head, tree, base: f.mainCommit },
        producer: { ...draft().producer, policy_digest: policyDigestOf(weakened) },
        finished_at: new Date().toISOString(),
      }));
      const result = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test" });
      assert.notEqual(result.certificate.verdict, "CERTIFIED");
      assert.deepEqual(result.certificate.checks.required.map((r) => [r.gate_id, r.outcome]), [["test.unit", "NOT_RUN"]]);
      assert.deepEqual(result.evaluation.dropped.map((d) => d.reason), ["policy_mismatch"]);
    } finally {
      f.cleanup();
    }
  });

  it("records origin without credentials", async () => {
    const f = fixture("PASS");
    try {
      git(f.clone, "remote", "set-url", "origin", "https://user:s3cr3t-token@git.example/org/demo.git");
      git(f.clone, "remote", "set-url", "--push", "origin", "https://git.example/org/demo.git");
      const result = await certifySubject("HEAD", { repoRoot: f.clone, verifierIdentity: "ci@test", policyRef: "refs/remotes/origin/main" });
      assert.equal(result.certificate.subject.repository, "https://git.example/org/demo.git");
      assert.equal(readFileSync(result.paths.certificate, "utf8").includes("s3cr3t"), false);
    } finally {
      f.cleanup();
    }
  });
});

describe("terafactory certify (CLI)", () => {
  it("exits 0 only for CERTIFIED and prints the verdict and certificate path", async () => {
    const f = fixture("PASS");
    try {
      const r = await capture(() => runCertifyCommand(["--identity", "ci@test"], f.clone));
      assert.equal(r.code, 0);
      assert.match(r.out, /terafactory\/certify: CERTIFIED · self-certified by ci@test · unsigned — [0-9a-f]{40}/);
      assert.match(r.out, /certificate: .*\.terafactory\/certificates\//);
    } finally {
      f.cleanup();
    }
  });

  it("exits 1 for FAILED and names the reason", async () => {
    const f = fixture("FAIL");
    try {
      const r = await capture(() => runCertifyCommand([], f.clone));
      assert.equal(r.code, 1);
      assert.match(r.out, /FAILED/);
      assert.match(r.out, /required gate test.unit failed/);
    } finally {
      f.cleanup();
    }
  });

  it("exits 1 with no evidence at all, never 0", async () => {
    const f = fixture(null);
    try {
      const r = await capture(() => runCertifyCommand(["--json"], f.clone));
      assert.equal(r.code, 1);
      assert.equal(JSON.parse(r.out).certificate.verdict, "NOT_CERTIFIED", "nothing ran, and not running is not certifying (on_not_run defaults to not_certified, KT-512)");
    } finally {
      f.cleanup();
    }
  });

  it("exits 2 with the failure_mode when certification cannot run", async () => {
    const f = fixture("PASS");
    try {
      const unresolvable = await capture(() => runCertifyCommand(["--subject", "no-such-ref"], f.clone));
      assert.equal(unresolvable.code, 2);
      assert.match(unresolvable.err, /certify\.subject_unresolvable/);
      const noPolicy = await capture(() => runCertifyCommand(["--policy-ref", "origin/absent"], f.clone));
      assert.equal(noPolicy.code, 2);
      assert.match(noPolicy.err, /certify\.policy_unresolvable/);
    } finally {
      f.cleanup();
    }
  });

  it("takes acceptance criteria from --criteria and rejects a non-array file", async () => {
    const f = fixture("PASS");
    const dir = mkdtempSync(join(tmpdir(), "tera-criteria-"));
    try {
      const good = join(dir, "c.json");
      writeFileSync(good, JSON.stringify([{ ac_id: "AC9", priority: "must", check: "NOT_ASSESSED" }]));
      const r = await capture(() => runCertifyCommand(["--criteria", good], f.clone));
      assert.equal(r.code, 1);
      assert.match(r.out, /criterion AC9 is not mapped/);
      const bad = join(dir, "bad.json");
      writeFileSync(bad, "{}");
      assert.equal((await capture(() => runCertifyCommand(["--criteria", bad], f.clone))).code, 64);
    } finally {
      f.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createCertifierPort — the merge queue's certifier", () => {
  function registryWithVerifyingUnit(unitId: string) {
    const runDir = mkdtempSync(join(tmpdir(), "tera-certify-run-"));
    const writer = { kind: "system" as const, component: "scheduler" };
    const registry = RunRegistry.create(runDir, `unit/${unitId}`, writer);
    for (const s of ["planned", "building", "verifying"] as const) registry.transitionUnit(unitId, s, writer);
    return { runDir, registry };
  }

  it("on CERTIFIED records certify.decided and takes verifying → certified as the certifier", async () => {
    const f = fixture("PASS");
    const { runDir, registry } = registryWithVerifyingUnit("U1");
    try {
      const port = createCertifierPort({ repoRoot: f.clone, registry, verifierIdentity: "queue@test" });
      // The queue's in-memory evidence is ignored: the verdict comes from the store.
      const verdict = await port.certify("U1", f.subject, []);
      assert.equal(verdict, "CERTIFIED");
      assert.equal(registry.unit("U1")?.state, "certified");
      const decided = readEventLog(eventsPath(runDir)).filter((e) => e.type === "certify.decided");
      assert.equal(decided.length, 1);
      assert.equal(decided[0]!.payload.verdict, "CERTIFIED");
      assert.equal(decided[0]!.payload.self_certified, true);
      assert.equal(decided[0]!.actor.id, CERTIFIER_WRITER.component);
    } finally {
      f.cleanup();
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("on FAILED records the decision and leaves the unit verifying", async () => {
    const f = fixture("FAIL");
    const { runDir, registry } = registryWithVerifyingUnit("U2");
    try {
      const port = createCertifierPort({ repoRoot: f.clone, registry, verifierIdentity: "queue@test", criteriaFor: () => [] });
      assert.equal(await port.certify("U2", f.subject, []), "FAILED");
      assert.equal(registry.unit("U2")?.state, "verifying");
      const decided = readEventLog(eventsPath(runDir)).filter((e) => e.type === "certify.decided");
      assert.equal(decided[0]!.payload.verdict, "FAILED");
    } finally {
      f.cleanup();
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("certify CLI rendering", () => {
  it("describes every decision reason in words, never as a raw kind", () => {
    const reasons: DecisionReason[] = [
      { kind: "no_required_gates" },
      { kind: "gate_fail", gate_id: "g" },
      { kind: "gate_inconclusive", gate_id: "g" },
      { kind: "gate_not_run", gate_id: "g" },
      { kind: "criterion_not_assessed", ac_id: "A" },
      { kind: "criterion_check_fail", ac_id: "A", gate_id: "g" },
      { kind: "criterion_check_inconclusive", ac_id: "A", gate_id: "g" },
      { kind: "criterion_check_not_run", ac_id: "A", gate_id: "g" },
    ];
    const texts = reasons.map(describeReason);
    assert.equal(new Set(texts).size, reasons.length);
    for (const [i, t] of texts.entries()) assert.equal(t.includes(reasons[i]!.kind), false, t);
  });

  it("prints help and rejects unreadable criteria", async () => {
    const help = await capture(() => runCertifyCommand(["--help"], tmpdir()));
    assert.equal(help.code, 0);
    assert.match(help.out, /Exit status: 0 CERTIFIED/);
    const missing = await capture(() => runCertifyCommand(["--criteria", join(tmpdir(), "absent-criteria.json")], tmpdir()));
    assert.equal(missing.code, 64);
  });
});
