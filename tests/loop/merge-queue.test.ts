// W3-RUNNER-009. Merge queue with evidence invalidation, against a
// real temp git repo with a real bare `origin` (the "host": the PR head is
// the remote unit branch), the real adapter loader over the fake git
// adapter fixture (and the shipped `none` adapter for the account-free
// row), and fake W2 evidence/certifier ports.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  drainMergeQueue,
  processNextMergeCandidate,
  selectNext,
  findStaleEvidence,
  type CertifierPort,
  type ConflictContext,
  type EvidencePort,
  type EvidenceSubject,
  type MergeCandidate,
  type MergeQueueOptions,
} from "../../cli/src/loop/merge-queue.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";
import type { EvidenceRecord } from "../../cli/src/types/generated/evidence-record.ts";
import type { CertificateVerdict, GateOutcome } from "../../cli/src/types/generated/vocabulary.ts";

const FAKE_ADAPTER_ROOT = resolve(import.meta.dirname, "fixtures");
const REAL_TERAFACTORY_ROOT = resolve(import.meta.dirname, "../..");
const QUEUE_WRITER = { kind: "system" as const, component: "merge_queue" };
const CERTIFIER_WRITER = { kind: "system" as const, component: "certifier" };
const UNIT_BRANCH = "unit";

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function evidence(id: string, gateId: string, subject: Partial<EvidenceSubject>, outcome: GateOutcome = "PASS"): EvidenceRecord {
  return {
    schema_version: 1,
    evidence_id: id,
    run_id: "run-1",
    unit_id: "U",
    gate_id: gateId,
    required: true,
    outcome,
    subject: { commit: subject.commit ?? "a".repeat(40), tree: subject.tree ?? "a".repeat(40), ...(subject.base !== undefined ? { base: subject.base } : {}) },
    producer: { command: "check", tool: { name: "t", version: "1" }, environment_id: "env", policy_digest: `sha256:${"0".repeat(64)}` },
    inputs: [],
    started_at: "2026-09-26T00:00:00Z",
    finished_at: "2026-09-26T00:00:01Z",
    // Fresh for the tests' lifetime: staleness here is about subject and policy (tests expiry on its own).
    freshness_ttl_s: 10 * 365 * 86400,
    content_hash: `sha256:${id}`,
  };
}

/** Shared call log so tests can assert reruns happen strictly before certification. */
type Call = { readonly op: "rerun"; readonly evidenceId: string } | { readonly op: "certify" };

class FakeEvidence implements EvidencePort {
  readonly reruns: { record: EvidenceRecord; subject: EvidenceSubject }[] = [];
  constructor(
    private readonly records: readonly EvidenceRecord[],
    private readonly log: Call[],
    private readonly rerunOutcome: GateOutcome = "PASS",
    private readonly bindTo?: (subject: EvidenceSubject) => EvidenceSubject,
  ) {}
  async listForUnit(): Promise<readonly EvidenceRecord[]> {
    return this.records;
  }
  async rerun(record: EvidenceRecord, subject: EvidenceSubject): Promise<EvidenceRecord> {
    this.reruns.push({ record, subject });
    this.log.push({ op: "rerun", evidenceId: record.evidence_id });
    return { ...record, evidence_id: `${record.evidence_id}-rerun`, outcome: this.rerunOutcome, subject: { ...(this.bindTo ? this.bindTo(subject) : subject) } };
  }
}

/** CERTIFIED only when every record passed and the fixed verdict allows it; takes the certified edge itself as the certifier. */
class FakeCertifier implements CertifierPort {
  readonly calls: { unitId: string; subject: EvidenceSubject; evidence: readonly EvidenceRecord[] }[] = [];
  constructor(
    private readonly registry: RunRegistry,
    private readonly log: Call[],
    private readonly verdictFor: (unitId: string) => CertificateVerdict = () => "CERTIFIED",
  ) {}
  async certify(unitId: string, subject: EvidenceSubject, ev: readonly EvidenceRecord[]): Promise<CertificateVerdict> {
    this.calls.push({ unitId, subject, evidence: ev });
    this.log.push({ op: "certify" });
    const fixed = this.verdictFor(unitId);
    const verdict: CertificateVerdict = fixed === "CERTIFIED" && ev.some((r) => r.outcome !== "PASS") ? "NOT_CERTIFIED" : fixed;
    if (verdict === "CERTIFIED") this.registry.transitionUnit(unitId, "certified", CERTIFIER_WRITER);
    return verdict;
  }
}

interface Fixture {
  readonly repoRoot: string;
  readonly origin: string;
  readonly runDir: string;
  readonly stateDir: string;
  readonly baseBefore: string;
  readonly baseAfter: string;
  /** The unit head published to origin before the queue runs. */
  readonly publishedHead: string;
  readonly registry: RunRegistry;
  readonly log: Call[];
  cleanup(): void;
}

/**
 * main: c0 -> c1 (base advanced after evidence was collected at c0, unless
 * advanceBase is false); unit: c0 -> u1, checked out and published to a bare
 * origin. `unitIds` are all moved to `verifying`.
 */
function setUp(opts: { conflict?: boolean; advanceBase?: boolean; unitIds?: readonly string[] } = {}): Fixture {
  const repoRoot = mkdtempSync(join(tmpdir(), "tera-mq-"));
  const origin = mkdtempSync(join(tmpdir(), "tera-mq-origin-"));
  git(origin, "init", "-q", "--bare", "-b", "main");
  git(repoRoot, "init", "-q", "-b", "main");
  git(repoRoot, "config", "user.email", "ci@test");
  git(repoRoot, "config", "user.name", "CI");
  git(repoRoot, "config", "commit.gpgsign", "false");
  git(repoRoot, "remote", "add", "origin", origin);
  writeFileSync(join(repoRoot, "shared.txt"), "base\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-q", "-m", "c0");
  const baseBefore = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "checkout", "-q", "-b", UNIT_BRANCH);
  writeFileSync(join(repoRoot, opts.conflict ? "shared.txt" : "unit.txt"), "unit change\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "-q", "-m", "u1");
  const publishedHead = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "checkout", "-q", "main");
  if (opts.advanceBase !== false) {
    writeFileSync(join(repoRoot, opts.conflict ? "shared.txt" : "main.txt"), "main change\n");
    git(repoRoot, "add", ".");
    git(repoRoot, "commit", "-q", "-m", "c1");
  }
  const baseAfter = git(repoRoot, "rev-parse", "HEAD");
  git(repoRoot, "push", "-q", "origin", "main", UNIT_BRANCH);
  git(repoRoot, "checkout", "-q", UNIT_BRANCH);

  const runDir = mkdtempSync(join(tmpdir(), "tera-mq-run-"));
  const stateDir = mkdtempSync(join(tmpdir(), "tera-mq-state-"));
  const registry = RunRegistry.create(runDir, "unit/U", QUEUE_WRITER);
  for (const unitId of opts.unitIds ?? ["U"]) {
    for (const s of ["planned", "building", "verifying"] as const) registry.transitionUnit(unitId, s, QUEUE_WRITER);
  }
  return {
    repoRoot,
    origin,
    runDir,
    stateDir,
    baseBefore,
    baseAfter,
    publishedHead,
    registry,
    log: [],
    cleanup() {
      for (const d of [repoRoot, origin, runDir, stateDir]) rmSync(d, { recursive: true, force: true });
    },
  };
}

/** Runs `body` against a fresh fixture and always removes its temp dirs (CLAUDE.md E.4). */
async function withFixture(opts: Parameters<typeof setUp>[0], body: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = setUp(opts);
  try {
    await body(fx);
  } finally {
    fx.cleanup();
  }
}

function candidate(fx: Fixture, overrides: Partial<MergeCandidate> & { noPr?: boolean } = {}): MergeCandidate {
  const { noPr, ...rest } = overrides;
  const base = { unitId: "U", rank: 0, worktree: fx.repoRoot, branch: UNIT_BRANCH };
  return noPr ? { ...base, ...rest } : { ...base, prNumber: 7, ...rest };
}

function options(fx: Fixture, evidencePort: EvidencePort, certifier: CertifierPort, overrides: Partial<MergeQueueOptions> & { env?: NodeJS.ProcessEnv } = {}): MergeQueueOptions {
  return {
    candidates: [candidate(fx)],
    mode: "local",
    base: "main",
    gitImpl: "fake",
    repoRoot: fx.repoRoot,
    consumerRoot: fx.repoRoot,
    registry: fx.registry,
    writer: QUEUE_WRITER,
    evidence: evidencePort,
    certifier,
    terafactoryRoot: FAKE_ADAPTER_ROOT,
    ...overrides,
    env: {
      ...process.env,
      FAKE_STATE_DIR: fx.stateDir,
      FAKE_MERGE_MARKER_FILE: join(fx.stateDir, "merges.log"),
      FAKE_REAL_PUSH: "1",
      FAKE_PR_BRANCH: UNIT_BRANCH,
      ...overrides.env,
    },
  };
}

function eventsOf(fx: Fixture): { type: string; payload: Record<string, unknown> }[] {
  return readEventLog(join(fx.runDir, "events.jsonl")).map((e) => ({ type: e.type, payload: e.payload as Record<string, unknown> }));
}

function mergeLog(fx: Fixture): string[] {
  const f = join(fx.stateDir, "merges.log");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
}

function remoteHead(fx: Fixture): string {
  return git(fx.origin, "rev-parse", `refs/heads/${UNIT_BRANCH}`);
}

function rebaseCalls(fx: Fixture): number {
  const f = join(fx.stateDir, "rebase_calls");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").length : 0;
}

function isMidRebase(fx: Fixture): boolean {
  return ["rebase-merge", "rebase-apply"].some((d) => existsSync(join(fx.repoRoot, ".git", d)));
}

function haltEntries(fx: Fixture): string[] {
  const dir = haltLogDir(fx.repoRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".yaml")).map((f) => readFileSync(join(dir, f), "utf8"));
}

function haltReason(outcome: Awaited<ReturnType<typeof processNextMergeCandidate>>): string | undefined {
  return outcome?.kind === "halted" ? outcome.reason : outcome?.kind;
}

describe("selectNext / findStaleEvidence (pure)", () => {
  const c = (unitId: string, rank: number): MergeCandidate => ({ unitId, rank, worktree: "/w", branch: "b" });
  const subject: EvidenceSubject = { commit: "c".repeat(40), tree: "d".repeat(40), base: "b".repeat(40) };

  it("returns null for an empty queue", () => {
    assert.equal(selectNext([]), null);
  });

  it("picks the lowest rank regardless of input order", () => {
    assert.equal(selectNext([c("B", 2), c("A", 1)])?.unitId, "A");
    assert.equal(selectNext([c("A", 1), c("B", 2)])?.unitId, "A");
  });

  it("breaks rank ties by unitId lexicographically", () => {
    assert.equal(selectNext([c("KT-9", 1), c("KT-10", 1), c("KT-2", 1)])?.unitId, "KT-10");
  });

  it("treats a record as stale unless base, commit and tree all match the subject", () => {
    const records = [
      evidence("bound", "g1", subject),
      evidence("other-base", "g2", { ...subject, base: "e".repeat(40) }),
      evidence("other-commit", "g3", { ...subject, commit: "f".repeat(40) }),
      evidence("other-tree", "g4", { ...subject, tree: "f".repeat(40) }),
      evidence("no-base", "g5", { commit: subject.commit, tree: subject.tree }),
    ];
    assert.deepEqual(findStaleEvidence(records, subject).map((r) => r.evidence_id), ["other-base", "other-commit", "other-tree", "no-base"]);
  });

  it("treats a record made under another policy, or past its freshness, as stale too: the certifier would refuse it (KT-416)", () => {
    const fresh = { ...evidence("fresh", "g1", subject), freshness_ttl_s: 86400 };
    const otherPolicy = { ...evidence("other-policy", "g2", subject), freshness_ttl_s: 86400, producer: { ...fresh.producer, policy_digest: `sha256:${"1".repeat(64)}` } };
    const expired = { ...evidence("expired", "g3", subject), freshness_ttl_s: 60 };
    const now = new Date("2026-09-26T00:30:00Z");
    assert.deepEqual(findStaleEvidence([fresh, otherPolicy, expired], subject, { policyDigest: fresh.producer.policy_digest, now }).map((r) => r.evidence_id), ["other-policy", "expired"]);
  });

  it("treats a narrow run as stale on its own revision: the whole check runs once, here, before certification (KT-468)", () => {
    const narrow: EvidenceRecord = { ...evidence("narrow", "command.test_unit", subject), scope: "narrow" };
    const full: EvidenceRecord = { ...evidence("full", "command.lint", subject), scope: "full" };
    assert.deepEqual(findStaleEvidence([narrow, full, evidence("unscoped", "ci.build", subject)], subject).map((r) => r.evidence_id), ["narrow"]);
  });
});

describe("merge queue, local mode (W3-RUNNER-009, FR-EXEC-05)", () => {
  it("returns null and emits nothing for an empty queue", async () => {
    await withFixture({}, async (fx) => {
      const before = eventsOf(fx).length;
      const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), { candidates: [] }));
      assert.equal(outcome, null);
      assert.equal(eventsOf(fx).length, before);
    });
  });

  it("base changed: drops a stale record the certifier does not need (an optional check on the host) instead of rerunning it (KT-416)", async () => {
    await withFixture({}, async (fx) => {
      const records = [evidence("e1", "unit-tests", { base: fx.baseBefore }), evidence("e2", "optional-preview", { base: fx.baseBefore })];
      const ev = Object.assign(new FakeEvidence(records, fx.log), { wanted: (r: EvidenceRecord) => r.gate_id !== "optional-preview" });
      const cert = new FakeCertifier(fx.registry, fx.log);
      const outcome = await processNextMergeCandidate(options(fx, ev, cert));
      assert.equal(outcome?.kind, "merged");
      assert.deepEqual(ev.reruns.map((r) => r.record.evidence_id), ["e1"]);
      assert.deepEqual(cert.calls[0]!.evidence.map((r) => r.evidence_id), ["e1-rerun"]);
    });
  });

  it("base changed: reruns every record on the rebased revision before certifying, then the host merges exactly the certified head", async () => {
    await withFixture({}, async (fx) => {
      const records = [evidence("e1", "unit-tests", { base: fx.baseBefore }), evidence("e2", "lint", { base: fx.baseBefore })];
      const ev = new FakeEvidence(records, fx.log);
      const cert = new FakeCertifier(fx.registry, fx.log);

      const outcome = await processNextMergeCandidate(options(fx, ev, cert));

      assert.equal(outcome?.kind, "merged");
      const head = git(fx.repoRoot, "rev-parse", "HEAD");
      const tree = git(fx.repoRoot, "rev-parse", "HEAD^{tree}");
      assert.equal(git(fx.repoRoot, "merge-base", "HEAD", "main"), fx.baseAfter, "unit branch must be rebased onto the advanced base");
      const certified = { commit: head, tree, base: fx.baseAfter };
      assert.deepEqual(ev.reruns.map((r) => r.subject), [certified, certified]);
      assert.deepEqual(fx.log, [{ op: "rerun", evidenceId: "e1" }, { op: "rerun", evidenceId: "e2" }, { op: "certify" }]);
      assert.deepEqual(cert.calls[0]!.evidence.map((r) => r.evidence_id), ["e1-rerun", "e2-rerun"], "certifier receives only post-rerun records");
      assert.deepEqual(cert.calls[0]!.subject, certified);

      assert.equal(remoteHead(fx), head, "the rebased, certified revision was lease-pushed to the PR branch");
      assert.deepEqual(mergeLog(fx), [`pr=7 strategy=squash match=${head} auto=false remote_head=${head}`], "the merge was head-matched to the certified commit");
      assert.equal(fx.registry.unit("U")?.state, "certified");

      const types = eventsOf(fx).map((e) => e.type).filter((t) => t.startsWith("merge.") || t.startsWith("gate."));
      assert.deepEqual(types, ["merge.queued", "merge.rebased", "gate.invalidated", "gate.finished", "gate.invalidated", "gate.finished", "merge.merged"]);
      const events = eventsOf(fx);
      assert.deepEqual(events.find((e) => e.type === "gate.invalidated")?.payload, { gate_id: "unit-tests", evidence_id: "e1", reason: "base_changed" });
      assert.deepEqual(events.find((e) => e.type === "merge.rebased")?.payload, { base: fx.baseAfter, head });
      assert.deepEqual(events.find((e) => e.type === "merge.merged")?.payload, { commit: head, pr_number: 7 });
    });
  });

  it("never merges on a host base that moved after the unit was certified on it: HALT git_error, nothing pushed or merged (KT-268)", async () => {
    await withFixture({}, async (fx) => {
      const records = [evidence("e1", "unit-tests", { base: fx.baseBefore })];
      const ev = new FakeEvidence(records, fx.log);
      const cert = new FakeCertifier(fx.registry, fx.log);
      const certify = cert.certify.bind(cert);
      const pushedBefore = remoteHead(fx);
      // A person merges something on the host while the unit is being certified.
      cert.certify = async (unitId, subject, e) => {
        const tree = git(fx.origin, "rev-parse", "main^{tree}");
        const moved = spawnSync("git", ["-c", "user.email=p@example.test", "-c", "user.name=Person", "commit-tree", tree, "-p", "main", "-m", "merged by a person"], { cwd: fx.origin, encoding: "utf8" }).stdout.trim();
        git(fx.origin, "update-ref", "refs/heads/main", moved);
        return certify(unitId, subject, e);
      };
      const outcome = await processNextMergeCandidate(options(fx, ev, cert, { base: "origin/main" }));
      assert.equal(haltReason(outcome), "git_error");
      assert.match(outcome?.kind === "halted" ? outcome.detail : "", /main moved on the host while the unit was being certified/);
      assert.deepEqual(mergeLog(fx), [], "nothing merged");
      assert.equal(remoteHead(fx), pushedBefore, "nothing pushed");
    });
  });

  // ADR-097: a base that moves while the checks run again is rebased onto and checked again, not a stop for a person.
  it("rebases onto a host base that moved while its checks ran again, checks it again and merges it", async () => {
    await withFixture({}, async (fx) => {
      const records = [evidence("e1", "unit-tests", { base: fx.baseBefore })];
      const ev = new FakeEvidence(records, fx.log);
      let moves = 0;
      const rerun = ev.rerun.bind(ev);
      // A person merges something on the host once, while the first rerun runs.
      ev.rerun = async (record, subject) => {
        if (moves++ === 0) {
          const tree = git(fx.origin, "rev-parse", "main^{tree}");
          const moved = spawnSync("git", ["-c", "user.email=p@example.test", "-c", "user.name=Person", "commit-tree", tree, "-p", "main", "-m", "merged by a person"], { cwd: fx.origin, encoding: "utf8" }).stdout.trim();
          git(fx.origin, "update-ref", "refs/heads/main", moved);
        }
        return rerun(record, subject);
      };
      const cert = new FakeCertifier(fx.registry, fx.log);
      const outcome = await processNextMergeCandidate(options(fx, ev, cert, { base: "origin/main" }));
      assert.equal(outcome?.kind, "merged");
      assert.equal(cert.calls.length, 1, "certified once, on the newest base");
      assert.equal(eventsOf(fx).filter((e) => e.type === "merge.rebased").length, 2, "rebased again onto the moved base");
    });
  });

  // ADR-097: a merge the host holds for a person's review is a typed wait for that review, not a git error.
  it("stops merge_blocked, naming the pull request and the review it waits for, when the host requires one", async () => {
    await withFixture({}, async (fx) => {
      const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), { env: { FAKE_MERGE_REFUSAL: "GraphQL: Pull request Review required. At least 1 approving review is required by reviewers with write access. (mergePullRequest)" } }));
      assert.equal(haltReason(outcome), "merge_blocked");
      assert.match(outcome?.kind === "halted" ? outcome.detail : "", /^PR #7 is certified and waits for a person's approving review on the git host before it merges: give it there, then press Resume/);
      const halted = eventsOf(fx).find((e) => e.type === "unit.halted")?.payload as { halt_code?: string; recovery_actions?: string[] } | undefined;
      assert.deepEqual([halted?.halt_code, halted?.recovery_actions], ["merge_blocked", ["resume"]], "a typed stop the floor can show, with its recovery");
    });
  });

  it("records the merge commit the host reports next to the certified commit", async () => {
    await withFixture({}, async (fx) => {
      const mergeCommit = "9".repeat(40);
      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), { env: { FAKE_MERGE_COMMIT: mergeCommit } }),
      );
      assert.equal(outcome?.kind === "merged" ? outcome.mergeCommit : outcome?.kind, mergeCommit);
      const head = git(fx.repoRoot, "rev-parse", "HEAD");
      assert.deepEqual(eventsOf(fx).find((e) => e.type === "merge.merged")?.payload, { commit: head, pr_number: 7, merge_commit: mergeCommit });
    });
  });

  it("evidence already bound to the unchanged base and current head is not rerun", async () => {
    await withFixture({ advanceBase: false }, async (fx) => {
      const head = git(fx.repoRoot, "rev-parse", "HEAD");
      const tree = git(fx.repoRoot, "rev-parse", "HEAD^{tree}");
      const records = [evidence("e1", "unit-tests", { commit: head, tree, base: fx.baseBefore })];
      const ev = new FakeEvidence(records, fx.log);
      const cert = new FakeCertifier(fx.registry, fx.log);

      const outcome = await processNextMergeCandidate(options(fx, ev, cert));

      assert.equal(outcome?.kind, "merged");
      assert.equal(ev.reruns.length, 0);
      assert.deepEqual(cert.calls[0]!.evidence, records);
      assert.equal(eventsOf(fx).filter((e) => e.type === "gate.invalidated").length, 0);
    });
  });

  it("evidence for an older unit commit on the same base is invalidated as input_changed and rerun", async () => {
    await withFixture({ advanceBase: false }, async (fx) => {
      const ev = new FakeEvidence([evidence("e1", "unit-tests", { commit: "f".repeat(40), tree: "f".repeat(40), base: fx.baseBefore })], fx.log);
      await processNextMergeCandidate(options(fx, ev, new FakeCertifier(fx.registry, fx.log)));
      assert.deepEqual(ev.reruns.map((r) => r.record.evidence_id), ["e1"]);
      assert.deepEqual(eventsOf(fx).find((e) => e.type === "gate.invalidated")?.payload, { gate_id: "unit-tests", evidence_id: "e1", reason: "input_changed" });
    });
  });

  it("evidence missing subject.base is treated as stale (fail closed)", async () => {
    await withFixture({}, async (fx) => {
      const ev = new FakeEvidence([evidence("e1", "lint", {})], fx.log);
      await processNextMergeCandidate(options(fx, ev, new FakeCertifier(fx.registry, fx.log)));
      assert.deepEqual(ev.reruns.map((r) => r.record.evidence_id), ["e1"]);
    });
  });

  it("a rerun bound to some other revision is never certified, pushed or merged", async () => {
    await withFixture({}, async (fx) => {
      const ev = new FakeEvidence([evidence("e1", "unit-tests", { base: fx.baseBefore })], fx.log, "PASS", (s) => ({ ...s, commit: "0".repeat(40) }));
      const cert = new FakeCertifier(fx.registry, fx.log);

      const outcome = await processNextMergeCandidate(options(fx, ev, cert));

      assert.equal(outcome?.kind === "not_certified" ? outcome.verdict : outcome?.kind, "FAILED");
      assert.equal(cert.calls.length, 0);
      assert.equal(remoteHead(fx), fx.publishedHead, "nothing was pushed");
      assert.deepEqual(mergeLog(fx), []);
    });
  });

  it("not certified: nothing pushed or merged, no HALT, unit left as the certifier left it", async () => {
    await withFixture({}, async (fx) => {
      const cert = new FakeCertifier(fx.registry, fx.log, () => "NOT_CERTIFIED");

      const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([evidence("e1", "g", { base: fx.baseBefore })], fx.log), cert));

      assert.equal(outcome?.kind === "not_certified" ? outcome.verdict : outcome?.kind, "NOT_CERTIFIED");
      assert.equal(remoteHead(fx), fx.publishedHead);
      assert.deepEqual(mergeLog(fx), []);
      assert.equal(fx.registry.unit("U")?.state, "verifying");
      assert.equal(haltEntries(fx).length, 0);
    });
  });

  it("a unit rebased on an earlier uncertified pass still lease-pushes against its last published head when re-queued", async () => {
    await withFixture({}, async (fx) => {
      const verdicts: CertificateVerdict[] = ["NOT_CERTIFIED", "CERTIFIED"];
      const cert = new FakeCertifier(fx.registry, fx.log, () => verdicts.shift()!);
      const opts = options(fx, new FakeEvidence([], fx.log), cert);

      assert.equal((await processNextMergeCandidate(opts))?.kind, "not_certified");
      assert.notEqual(git(fx.repoRoot, "rev-parse", "HEAD"), fx.publishedHead, "first pass rebased locally");
      const second = await processNextMergeCandidate(opts);

      assert.equal(second?.kind, "merged");
      assert.equal(remoteHead(fx), git(fx.repoRoot, "rev-parse", "HEAD"));
    });
  });

  it("a failing rerun means no CERTIFIED verdict and no merge", async () => {
    await withFixture({}, async (fx) => {
      const ev = new FakeEvidence([evidence("e1", "unit-tests", { base: fx.baseBefore })], fx.log, "FAIL");
      const outcome = await processNextMergeCandidate(options(fx, ev, new FakeCertifier(fx.registry, fx.log)));
      assert.equal(outcome?.kind, "not_certified");
      assert.deepEqual(mergeLog(fx), []);
      assert.deepEqual(eventsOf(fx).find((e) => e.type === "gate.finished")?.payload, { gate_id: "unit-tests", outcome: "FAIL", evidence_id: "e1-rerun" });
    });
  });

  it("a unit not at verifying is skipped before any event or git call", async () => {
    await withFixture({}, async (fx) => {
      fx.registry.transitionUnit("P", "planned", QUEUE_WRITER);
      const before = eventsOf(fx).length;
      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), { candidates: [candidate(fx, { unitId: "P" })] }),
      );
      assert.deepEqual(outcome, { kind: "skipped", unitId: "P", state: "planned" });
      assert.equal(eventsOf(fx).length, before);
      assert.equal(rebaseCalls(fx), 0);
    });
  });

  it("rebase conflict fixed by the one bounded resolution attempt: resolver gets the conflict context on an aborted worktree", async () => {
    await withFixture({}, async (fx) => {
      const seen: ConflictContext[] = [];
      let midRebaseAtResolve = true;

      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([evidence("e1", "g", { base: fx.baseBefore })], fx.log), new FakeCertifier(fx.registry, fx.log), {
          resolveConflict: async (ctx) => {
            seen.push(ctx);
            midRebaseAtResolve = isMidRebase(fx);
          },
          env: { FAKE_REBASE_FAIL_COUNT: "1" },
        }),
      );

      assert.equal(outcome?.kind, "merged");
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.worktree, fx.repoRoot);
      assert.equal(seen[0]!.baseSha, fx.baseAfter);
      assert.match(seen[0]!.detail, /rebase_failed/);
      assert.equal(midRebaseAtResolve, false, "the worktree must be aborted before the resolver runs");
      assert.equal(rebaseCalls(fx), 2);
    });
  });

  it("real rebase conflict with no resolver: HALT merge_conflict_unresolvable on the run's trace, worktree clean, nothing pushed", async () => {
    await withFixture({ conflict: true }, async (fx) => {
      const cert = new FakeCertifier(fx.registry, fx.log);

      const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([evidence("e1", "g", { base: fx.baseBefore })], fx.log), cert));

      assert.equal(haltReason(outcome), "merge_conflict_unresolvable");
      assert.equal(isMidRebase(fx), false);
      assert.equal(git(fx.repoRoot, "rev-parse", "HEAD"), fx.publishedHead);
      assert.equal(fx.registry.unit("U")?.state, "halted");
      assert.equal(cert.calls.length, 0);
      assert.equal(remoteHead(fx), fx.publishedHead);
      const entries = haltEntries(fx);
      assert.equal(entries.length, 1);
      assert.match(entries[0]!, /failure_mode:\s*"?merge_conflict_unresolvable"?/);
      assert.ok(entries[0]!.includes(fx.registry.runTraceId), "halt entry carries the run's trace id");
    });
  });

  it("a throwing resolver and a resolver that exceeds its time bound both HALT merge_conflict_unresolvable", async () => {
    for (const resolveConflict of [
      async () => {
        throw new Error("agent crashed");
      },
      () => new Promise<void>(() => {}),
    ]) {
      await withFixture({}, async (fx) => {
        const outcome = await processNextMergeCandidate(
          options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), {
            resolveConflict,
            resolveConflictTimeoutMs: 50,
            env: { FAKE_REBASE_FAIL_COUNT: "1" },
          }),
        );
        assert.equal(haltReason(outcome), "merge_conflict_unresolvable");
        assert.equal(rebaseCalls(fx), 1, "no retry after an unresolved attempt");
        assert.equal(isMidRebase(fx), false);
      });
    }
  });

  it("conflict persisting after the resolver: resolver called exactly once, then HALT", async () => {
    await withFixture({}, async (fx) => {
      let resolverCalls = 0;
      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), {
          resolveConflict: async () => {
            resolverCalls += 1;
          },
          env: { FAKE_REBASE_FAIL_COUNT: "5" },
        }),
      );
      assert.equal(haltReason(outcome), "merge_conflict_unresolvable");
      assert.equal(resolverCalls, 1);
      assert.equal(rebaseCalls(fx), 2);
      assert.equal(isMidRebase(fx), false);
    });
  });

  it("a failing `git rebase --abort` is a typed git_error HALT, not a raw throw", async () => {
    await withFixture({}, async (fx) => {
      const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), { env: { FAKE_REBASE_CORRUPT: "1" } }));
      assert.equal(haltReason(outcome), "git_error");
      assert.match(outcome?.kind === "halted" ? outcome.detail : "", /could not abort/);
      assert.equal(fx.registry.unit("U")?.state, "halted");
    });
  });

  it("non-conflict rebase failure, a host adapter that cannot rebase, and an unresolvable base ref are each HALT git_error", async () => {
    const cases: { env?: NodeJS.ProcessEnv; base?: string }[] = [{ env: { FAKE_REBASE_ERROR: "1" } }, { env: { FAKE_REBASE_NOT_CONFIGURED: "1" } }, { base: "no-such-ref" }];
    for (const c of cases) {
      await withFixture({}, async (fx) => {
        const cert = new FakeCertifier(fx.registry, fx.log);
        const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([], fx.log), cert, { ...(c.base ? { base: c.base } : {}), ...(c.env ? { env: c.env } : {}) }));
        assert.equal(haltReason(outcome), "git_error");
        assert.equal(fx.registry.unit("U")?.state, "halted");
        assert.equal(cert.calls.length, 0);
        assert.equal(haltEntries(fx).length, 1);
        // git's own reason is in the halt, not only the adapter's.
        if (c.env?.["FAKE_REBASE_ERROR"]) assert.match(haltEntries(fx)[0]!, /cannot rebase: You have unstaged changes/);
      });
    }
  });

  it("a lease rejected because someone else pushed the PR branch is HALT git_error and nothing merges", async () => {
    await withFixture({}, async (fx) => {
      const other = mkdtempSync(join(tmpdir(), "tera-mq-other-"));
      try {
        git(other, "clone", "-q", "-b", UNIT_BRANCH, fx.origin, ".");
        git(other, "-c", "user.email=x@y", "-c", "user.name=x", "commit", "-q", "--allow-empty", "-m", "someone else");
        git(other, "push", "-q", "origin", UNIT_BRANCH);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
      const intruder = remoteHead(fx);

      const outcome = await processNextMergeCandidate(options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log)));

      assert.equal(haltReason(outcome), "git_error");
      assert.match(outcome?.kind === "halted" ? outcome.detail : "", /tera_git_branch_push/);
      assert.equal(remoteHead(fx), intruder, "the lease protected the other push");
      assert.deepEqual(mergeLog(fx), []);
    });
  });

  it("a merge adapter failure is HALT git_error with one halt-log entry and no merge.merged", async () => {
    await withFixture({}, async (fx) => {
      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([evidence("e1", "g", { base: fx.baseBefore })], fx.log), new FakeCertifier(fx.registry, fx.log), { env: { FAKE_MERGE_FAIL: "1" } }),
      );
      assert.equal(haltReason(outcome), "git_error");
      assert.equal(haltEntries(fx).length, 1);
      assert.equal(eventsOf(fx).some((e) => e.type === "merge.merged"), false);
    });
  });

  it("git=none: the shipped none adapter really rebases, so the account-free subject is honest; certified_unmerged with no push or merge", async () => {
    await withFixture({}, async (fx) => {
      const ev = new FakeEvidence([evidence("e1", "unit-tests", { base: fx.baseBefore })], fx.log);
      const cert = new FakeCertifier(fx.registry, fx.log);

      const outcome = await processNextMergeCandidate(
        options(fx, ev, cert, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, candidates: [candidate(fx, { noPr: true })] }),
      );

      assert.equal(outcome?.kind, "certified_unmerged");
      const head = git(fx.repoRoot, "rev-parse", "HEAD");
      assert.equal(git(fx.repoRoot, "merge-base", "HEAD", "main"), fx.baseAfter, "none.sh rebased onto the pinned base");
      assert.deepEqual(cert.calls[0]!.subject, { commit: head, tree: git(fx.repoRoot, "rev-parse", "HEAD^{tree}"), base: fx.baseAfter });
      assert.equal(remoteHead(fx), fx.publishedHead, "nothing pushed");
      const types = eventsOf(fx).map((e) => e.type);
      assert.equal(types.includes("merge.rebased"), true);
      assert.equal(types.includes("merge.merged"), false);
      assert.equal(fx.registry.unit("U")?.state, "certified");
    });
  });

  it("with gate-passed units at ranks 2 and 1, processes the rank-1 unit first", async () => {
    await withFixture({ unitIds: ["R1", "R2"] }, async (fx) => {
      const cert = new FakeCertifier(fx.registry, fx.log);
      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([], fx.log), cert, {
          candidates: [candidate(fx, { unitId: "R2", rank: 2, worktree: join(fx.repoRoot, "does-not-exist") }), candidate(fx, { unitId: "R1", rank: 1 })],
        }),
      );
      assert.equal(outcome?.unitId, "R1");
      assert.deepEqual(eventsOf(fx).find((e) => e.type === "merge.queued")?.payload, { rank: 1 });
      assert.deepEqual(cert.calls.map((c) => c.unitId), ["R1"]);
    });
  });

  it("drain processes every candidate once in rank order, so a not-certified unit never blocks the next", async () => {
    await withFixture({ unitIds: ["A", "B"] }, async (fx) => {
      const cert = new FakeCertifier(fx.registry, fx.log, (unitId) => (unitId === "A" ? "NOT_CERTIFIED" : "CERTIFIED"));
      fx.registry.transitionUnit("P", "planned", QUEUE_WRITER);

      const outcomes = await drainMergeQueue(
        options(fx, new FakeEvidence([], fx.log), cert, {
          candidates: [candidate(fx, { unitId: "B", rank: 1 }), candidate(fx, { unitId: "P", rank: 2 }), candidate(fx, { unitId: "A", rank: 0 })],
        }),
      );

      assert.deepEqual(
        outcomes.map((o) => [o.unitId, o.kind]),
        [
          ["A", "not_certified"],
          ["B", "merged"],
          ["P", "skipped"],
        ],
      );
    });
  });
});

describe("merge queue, host mode (FR-EXEC-05: the git host's own merge queue)", () => {
  it("enqueues the PR head-matched to the published revision, with no local rebase or rerun", async () => {
    await withFixture({}, async (fx) => {
      const ev = new FakeEvidence([evidence("e1", "g", { base: fx.baseBefore })], fx.log);
      const cert = new FakeCertifier(fx.registry, fx.log);

      const outcome = await processNextMergeCandidate(options(fx, ev, cert, { mode: "host" }));

      assert.deepEqual(outcome, { kind: "enqueued", unitId: "U", commit: fx.publishedHead, prNumber: 7 });
      assert.deepEqual(mergeLog(fx), [`pr=7 strategy=squash match=${fx.publishedHead} auto=true remote_head=${fx.publishedHead}`]);
      assert.equal(rebaseCalls(fx), 0);
      assert.equal(ev.reruns.length, 0);
      assert.equal(cert.calls.length, 0);
    });
  });

  it("host mode without a PR is HALT git_error", async () => {
    await withFixture({}, async (fx) => {
      const outcome = await processNextMergeCandidate(
        options(fx, new FakeEvidence([], fx.log), new FakeCertifier(fx.registry, fx.log), { mode: "host", candidates: [candidate(fx, { noPr: true })] }),
      );
      assert.equal(haltReason(outcome), "git_error");
    });
  });
});
