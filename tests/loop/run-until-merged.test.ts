// W3-RUNNER-007. Integration test of the full attempt loop:
// harness run/resume -> publish -> poll checks -> feedback+retry or
// merge, against a fake HarnessClient (no real subprocess — that's
// already proven per-protocol in codex-client.test.ts/acp-client.test.ts)
// and the real adapter loader against a fake git adapter fixture
// (tests/loop/fixtures/), so this test proves the ORCHESTRATION, not the
// protocols underneath it.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { factoryBuild } from "../../cli/src/runtime/version.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runUnitUntilMerged, type RunUntilMergedOptions } from "../../cli/src/loop/run-until-merged.ts";
import type { Objection } from "../../cli/src/loop/inspection.ts";
import { LESSON_FILE, lessonPath, readLesson } from "../../cli/src/memory/builder-lesson.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { recoverUnit } from "../../cli/src/loop/recovery.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { AttemptStoppedError, type HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClientResult } from "../../cli/src/types/generated/harness-result.ts";
import { haltLogDir } from "../../cli/src/audit/chain-verifier.ts";

const FAKE_ADAPTER_ROOT = resolve(import.meta.dirname, "fixtures");
const REAL_TERAFACTORY_ROOT = resolve(import.meta.dirname, "../..");
const SCHEDULER_WRITER = { kind: "system" as const, component: "scheduler" };

function baseResult(overrides: Partial<HarnessClientResult> = {}): HarnessClientResult {
  return {
    exit_code: 0,
    terminal_state: "completed",
    session_id: "sess-1",
    final_message: "done",
    cost: { tokens_in: 10, tokens_out: 5, usd: 0.01 },
    duration_ms: 5,
    files_written: ["src/index.ts"],
    ...overrides,
  };
}

/** Scripted fake HarnessClient — returns one queued result per run()/resume() call, records every call's promptPath content for feedback assertions. */
class FakeHarnessClient implements HarnessClient {
  readonly promptsSeen: string[] = [];
  private readonly queue: HarnessClientResult[];

  constructor(results: readonly HarnessClientResult[]) {
    this.queue = [...results];
  }

  private worktree = "";

  /** What the "agent" does to its worktree on each run()/resume(); by default it writes one new file, as a working agent would. */
  onRun: (worktree: string, call: number) => void = (worktree, call) => writeFileSync(join(worktree, `agent-work-${call}.txt`), `attempt ${call}\n`);

  async run(_unitId: string, worktree: string, promptPath: string, _policyDigest: string): Promise<HarnessClientResult> {
    this.worktree = worktree;
    this.promptsSeen.push(readFileSync(promptPath, "utf8"));
    this.onRun(worktree, this.promptsSeen.length);
    return this.next();
  }

  async resume(_sessionId: string, promptPath: string): Promise<HarnessClientResult> {
    this.promptsSeen.push(readFileSync(promptPath, "utf8"));
    this.onRun(this.worktree, this.promptsSeen.length);
    return this.next();
  }

  async stop(): Promise<void> {}

  async *events(): AsyncIterable<never> {}

  private next(): HarnessClientResult {
    const result = this.queue.shift();
    if (!result) throw new Error("FakeHarnessClient: no more scripted results");
    return result;
  }
}

function readHaltLogEntries(consumerRoot: string): string[] {
  const dir = haltLogDir(consumerRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => readFileSync(join(dir, f), "utf8"));
}

interface Fixture {
  readonly repoRoot: string;
  readonly runDir: string;
  readonly stateDir: string;
  cleanup(): void;
}

function setUp(): Fixture {
  const repoRoot = mkdtempSync(join(tmpdir(), "tera-rum-"));
  spawnSync("git", ["init", "-b", "main"], { cwd: repoRoot });
  spawnSync("git", ["config", "user.email", "ci@test"], { cwd: repoRoot });
  spawnSync("git", ["config", "user.name", "CI"], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "agentic.config.yaml"), "project:\n  name: test\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\n");
  // A unit worktree always starts from its base; the pre-publish secret scan diffs against it.
  spawnSync("git", ["add", "agentic.config.yaml"], { cwd: repoRoot });
  spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: repoRoot });
  // Like a real unit worktree, the attempt works on its own branch, never on the base.
  spawnSync("git", ["checkout", "-q", "-b", "unit/work"], { cwd: repoRoot });
  const runDir = mkdtempSync(join(tmpdir(), "tera-rum-run-"));
  const stateDir = mkdtempSync(join(tmpdir(), "tera-rum-state-"));
  return {
    repoRoot,
    runDir,
    stateDir,
    cleanup() {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(runDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

function options(
  fixture: Fixture,
  unitId: string,
  harness: HarnessClient,
  registry: RunRegistry,
  overrides: Partial<RunUntilMergedOptions> & { env?: NodeJS.ProcessEnv } = {},
): RunUntilMergedOptions {
  // Where the orchestrator writes the first attempt's prompt (design.md §7.5).
  const promptPath = join(fixture.runDir, "attempts", unitId, "1", "prompt.md");
  mkdirSync(dirname(promptPath), { recursive: true });
  writeFileSync(promptPath, "Fix KT-300.");
  return {
    unitId,
    worktree: fixture.repoRoot,
    promptPath,
    branch: `unit/${unitId}`,
    base: "main",
    prTitle: `${unitId}: fix it`,
    prBody: `closes ${unitId}`,
    harness,
    policyDigest: "sha256:deadbeef",
    gitImpl: "fake",
    repoRoot: fixture.repoRoot,
    consumerRoot: fixture.repoRoot,
    maxAttempts: 3,
    autoMerge: false,
    registry,
    writer: SCHEDULER_WRITER,
    pollIntervalMs: 1,
    maxPolls: 5,
    terafactoryRoot: FAKE_ADAPTER_ROOT,
    ...overrides,
    env: { ...process.env, FAKE_STATE_DIR: fixture.stateDir, ...overrides.env },
  };
}

describe("runUnitUntilMerged — what is published is only the verified tree (KT-811)", () => {
  it("pushes one commit with the passing attempt's tree, never the earlier attempt a gate failed for what it added", async () => {
    const fixture = setUp();
    const origin = mkdtempSync(join(tmpdir(), "tera-rum-origin-"));
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    spawnSync("git", ["remote", "add", "origin", origin], { cwd: fixture.repoRoot });
    spawnSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repoRoot });
    spawnSync("git", ["checkout", "-q", "-b", "unit/KT-811"], { cwd: fixture.repoRoot });
    // What a secrets gate would catch, as a marker the loop's own pre-publish scan does not know (BILLING-3's JWT on QA).
    const caught = "PORTAL-TOKEN-OF-ATTEMPT-ONE";
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => writeFileSync(join(worktree, "portal_token_spec.rb"), call === 1 ? `TOKEN = "${caught}"\n` : "TOKEN = build_token\n");
    const answers: VerifyAnswer[] = [{ kind: "failed", feedback: "### security.secrets failed", gates: ["security.secrets"] }, { kind: "passed" }];
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-811", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-811", harness, registry, { verify: async () => answers.shift()!, env: { FAKE_REAL_PUSH: "1" } }));
    assert.notEqual(outcome.kind, "halted", JSON.stringify(outcome));
    const remote = (...args: string[]) => spawnSync("git", args, { cwd: origin, encoding: "utf8" }).stdout;
    assert.equal(remote("rev-list", "--count", "main..unit/KT-811").trim(), "1", "one commit published");
    assert.equal(remote("log", "-p", "--all").includes(caught), false, "the attempt the gate failed never reached the remote");
    assert.equal(remote("rev-parse", "unit/KT-811^{tree}").trim(), spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: fixture.repoRoot, encoding: "utf8" }).stdout.trim(), "the tree verified");
    rmSync(origin, { recursive: true, force: true });
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — secret scan before publish (W12-AUDIT-002)", () => {
  it("HALTs with secret_detected, and pushes nothing, when the attempt's commits add a secret", async () => {
    const fixture = setUp();
    spawnSync("git", ["checkout", "-q", "-b", "unit/KT-399"], { cwd: fixture.repoRoot });
    writeFileSync(join(fixture.repoRoot, "config.ts"), `export const token = "ghp_${"Z".repeat(36)}";\n`);
    spawnSync("git", ["add", "config.ts"], { cwd: fixture.repoRoot });
    spawnSync("git", ["commit", "-q", "-m", "agent commit"], { cwd: fixture.repoRoot });
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-399", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-399", harness, registry, { env: { FAKE_PUSH_FAIL: "1" } }));
    assert.equal(outcome.kind, "halted");
    if (outcome.kind === "halted") {
      assert.equal(outcome.reason, "secret_detected");
      assert.match(outcome.detail, /config\.ts \(github_token\)/);
      assert.equal(outcome.detail.includes("ghp_"), false);
    }
    assert.equal(registry.unit("KT-399")?.state, "halted");
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — the loop commits the attempt's work (ADR-062)", () => {
  const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout.trim();

  it("commits what the agent left uncommitted, so no prompt has to ask the agent to commit", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    harness.onRun = (worktree) => writeFileSync(join(worktree, "fix.ts"), "export const fixed = true;\n");
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-310", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-310", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));
    assert.equal(outcome.kind, "merged");
    assert.equal(git(fixture.repoRoot, "log", "-1", "--format=%s"), "KT-310: fix it (attempt 1)");
    assert.equal(git(fixture.repoRoot, "log", "-1", "--format=%an"), "CI", "without an agent named, the repository identity authors it");
    assert.equal(git(fixture.repoRoot, "show", "HEAD:fix.ts"), "export const fixed = true;");
    assert.equal(git(fixture.repoRoot, "status", "--porcelain"), "");
    fixture.cleanup();
  });

  it("has the runner hand the session's files back as each session ends, before the loop reads or commits them (KT-481)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    harness.onRun = (worktree) => writeFileSync(join(worktree, "fix.ts"), "export const fixed = true;\n");
    const seen: { head: string; dirty: string }[] = [];
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-481", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-481", harness, registry, {
      gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT,
      afterSession: () => seen.push({ head: git(fixture.repoRoot, "log", "-1", "--format=%s"), dirty: git(fixture.repoRoot, "status", "--porcelain") }),
    }));
    assert.equal(outcome.kind, "merged");
    assert.deepEqual(seen, [{ head: "base", dirty: "?? fix.ts" }], "once, after the session wrote its file and before the loop committed it");
    assert.equal(git(fixture.repoRoot, "log", "-1", "--format=%s"), "KT-481: fix it (attempt 1)");

    // A session that fails is handed back too, before the failure goes on.
    const failing = setUp();
    let handedBack = 0;
    const throwing: HarnessClient = { ...new NoneHarnessClient(), run: async () => { throw new Error("the agent crashed"); } } as unknown as HarnessClient;
    await assert.rejects(runUnitUntilMerged(options(failing, "KT-482", throwing, RunRegistry.create(failing.runDir, "unit/KT-482", SCHEDULER_WRITER), { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, afterSession: () => void handedBack++ })), /the agent crashed/);
    assert.equal(handedBack, 1);
    fixture.cleanup();
    failing.cleanup();
  });

  it("names the agent as author of the loop's commit, unless policy keeps the repository identity (KT-140)", async () => {
    for (const [commitAuthor, expected] of [["agent", "codex (terafactory)"], ["repository", "CI"]] as const) {
      const fixture = setUp();
      const harness = new FakeHarnessClient([baseResult()]);
      harness.onRun = (worktree) => writeFileSync(join(worktree, "fix.ts"), "export const fixed = true;\n");
      const registry = RunRegistry.create(fixture.runDir, "unit/KT-313", SCHEDULER_WRITER);
      await runUnitUntilMerged(options(fixture, "KT-313", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, agent: "codex", commitAuthor }));
      assert.equal(git(fixture.repoRoot, "log", "-1", "--format=%an"), expected, commitAuthor);
      fixture.cleanup();
    }
  });

  it("leaves an agent's own commit alone — a clean worktree gets no extra commit", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    harness.onRun = (worktree) => {
      writeFileSync(join(worktree, "fix.ts"), "x\n");
      git(worktree, "add", "fix.ts");
      git(worktree, "commit", "-q", "-m", "KT-311: agent's own commit");
    };
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-311", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-311", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));
    assert.equal(outcome.kind, "merged");
    assert.equal(git(fixture.repoRoot, "log", "-1", "--format=%s"), "KT-311: agent's own commit");
    fixture.cleanup();
  });

  it("still catches a secret the agent left uncommitted — the commit comes before the scan", async () => {
    const fixture = setUp();
    git(fixture.repoRoot, "checkout", "-q", "-b", "unit/KT-312");
    const harness = new FakeHarnessClient([baseResult()]);
    harness.onRun = (worktree) => writeFileSync(join(worktree, "config.ts"), `export const token = "ghp_${"Y".repeat(36)}";\n`);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-312", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-312", harness, registry, { env: { FAKE_PUSH_FAIL: "1" } }));
    assert.equal(outcome.kind, "halted");
    if (outcome.kind === "halted") assert.equal(outcome.reason, "secret_detected");
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — an attempt that changes nothing never reaches verifying", () => {

  it("feeds a no-change attempt back, then reaches verifying once the agent writes the change", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => {
      if (call === 2) writeFileSync(join(worktree, "model.ts"), "export {};\n");
    };
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-320", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-320", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 2 }));
    assert.equal(outcome.kind, "merged");
    assert.equal(outcome.attempts, 2);
    assert.match(harness.promptsSeen[1]!, /ended without changing any file/);
    fixture.cleanup();
  });

  it("HALTs with no_change when the last attempt still changed nothing", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.onRun = () => undefined;
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-321", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-321", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 2 }));
    assert.equal(outcome.kind, "halted");
    if (outcome.kind === "halted") {
      assert.equal(outcome.reason, "no_change");
      assert.equal(outcome.attempts, 2);
    }
    assert.equal(registry.unit("KT-321")?.state, "halted");
    assert.match(readHaltLogEntries(fixture.repoRoot).join("\n"), /failure_mode:\s*"no_change"/);
    fixture.cleanup();
  });

  it("exempts the none agent, which does no work by design", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-322", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-322", new NoneHarnessClient(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));
    assert.equal(outcome.kind, "merged");
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — attempt/publish/checks/feedback loop (W3-RUNNER-007)", () => {
  it("merges on the first attempt when checks pass immediately", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-300", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-300", harness, registry, {
        env: {
          FAKE_NEW_PR_NUMBER: "5",
          FAKE_NEW_PR_URL: "http://example.com/pr/5",
          FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "build", state: "pass" }]]),
        },
      }),
    );

    assert.equal(outcome.kind, "merged");
    if (outcome.kind === "merged") {
      assert.equal(outcome.attempts, 1);
      assert.equal(outcome.prNumber, 5);
    }
    assert.equal(registry.unit("KT-300")?.state, "verifying");
    assert.equal(registry.unit("KT-300")?.attempts_count, 1);
    const finished = readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.finished");
    assert.equal(finished.length, 1);
    assert.equal((finished[0]!.payload as { duration_ms?: number }).duration_ms, baseResult().duration_ms);
    fixture.cleanup();
  });

  it("asks for the checks of the commit it pushed, and waits while the PR still shows its previous head's (ACQA-124, KT-487)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-487", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-487", harness, registry, {
      pollIntervalMs: 1,
      env: { FAKE_NEW_PR_NUMBER: "7", FAKE_STALE_POLLS: "2", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "build", state: "pass" }]]) },
    }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 1], "a stale answer is neither a pass nor a failure: no retry was sent");
    const heads = readFileSync(join(fixture.stateDir, "pr_checks_heads_7"), "utf8").trim().split("\n");
    const pushed = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fixture.repoRoot, encoding: "utf8" }).stdout.trim();
    assert.equal(heads.length, 3, "polled past the two stale answers");
    assert.deepEqual(heads, [pushed, pushed, pushed], "every poll named the commit pushed");
    assert.equal(registry.unitEvents("KT-487").filter((e) => e.type === "attempt.feedback").length, 0);
    fixture.cleanup();
  });

  it("never sends the builder the factory's own terafactory/certify result, which an earlier attempt left on the commit (testbed AW-106)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-306", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-306", harness, registry, {
        env: { FAKE_NEW_PR_NUMBER: "6", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "build", state: "pass" }, { name: "terafactory/certify", state: "fail" }]]) },
      }),
    );
    assert.equal(outcome.kind, "merged", "CI passed: the certifier's verdict is the loop's to make, not a check to fix");
    assert.equal(registry.unit("KT-306")?.attempts_count, 1);
    assert.equal(readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.feedback").length, 0);
    fixture.cleanup();
  });

  it("enters from the unit's current state — a unit the scheduler already moved to building runs without a transition error", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-305", SCHEDULER_WRITER);
    registry.transitionUnit("KT-305", "planned", SCHEDULER_WRITER);
    registry.transitionUnit("KT-305", "building", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(options(fixture, "KT-305", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));

    assert.equal(outcome.kind, "merged");
    assert.equal(registry.unit("KT-305")?.state, "verifying");
    const transitions = readEventLog(join(fixture.runDir, "events.jsonl"))
      .filter((e) => e.type === "unit.state_changed")
      .map((e) => (e.payload as { to: string }).to);
    assert.deepEqual(transitions, ["planned", "building", "verifying"], "no duplicate planned/building transition");
    fixture.cleanup();
  });

  it("enters from planned — skips queued->planned and moves straight to building", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-306", SCHEDULER_WRITER);
    registry.transitionUnit("KT-306", "planned", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(options(fixture, "KT-306", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));

    assert.equal(outcome.kind, "merged");
    assert.equal(registry.unit("KT-306")?.state, "verifying");
    fixture.cleanup();
  });

  it("keeps the builder's lesson with the run and out of the commit, the last attempt's replacing an earlier one's (KT-408)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => {
      writeFileSync(join(worktree, `agent-work-${call}.txt`), `attempt ${call}\n`);
      writeFileSync(join(worktree, LESSON_FILE), `lesson from attempt ${call}\n`);
    };
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-302", SCHEDULER_WRITER);
    const keep = lessonPath(fixture.runDir, "KT-302");
    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-302", harness, registry, {
        lessonPath: keep,
        env: { FAKE_NEW_PR_NUMBER: "10", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "test", state: "fail" }], [{ name: "test", state: "pass" }]]) },
      }),
    );
    assert.equal(outcome.kind, "merged");
    assert.deepEqual(readLesson(keep), { kind: "lesson", text: "lesson from attempt 2" }, "the last attempt's lesson is the one kept");
    const committed = spawnSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: fixture.repoRoot, encoding: "utf8" }).stdout;
    assert.match(committed, /agent-work-1\.txt/);
    assert.doesNotMatch(committed, /lesson\.md/, "never committed, so it never reaches the pull request");
    fixture.cleanup();
  });

  it("feeds a failing check back into the next attempt, then merges once it passes", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-301", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-301", harness, registry, {
        env: {
          FAKE_NEW_PR_NUMBER: "9",
          FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "test", state: "fail", link: "http://x/1" }], [{ name: "test", state: "pass" }]]),
        },
        // What the host says failed, read for the retry: asked only for the checks the change broke.
        failureDetails: async (failing) => failing.map((name) => ({ name, link: "http://x/1", log_tail: "FAIL src/add.test.ts\n  expected 3, got 4", failed_tests: ["add › adds two numbers"] })),
      }),
    );

    assert.equal(outcome.kind, "merged");
    if (outcome.kind === "merged") assert.equal(outcome.attempts, 2);
    assert.equal(harness.promptsSeen.length, 2);
    assert.match(harness.promptsSeen[1]!, /test.*http:\/\/x\/1/s, "the retry prompt must include the failing check's name and link");
    assert.match(harness.promptsSeen[1]!, /Failing tests: add › adds two numbers\n\n  The end of its log:\n\n  ```\n  FAIL src\/add\.test\.ts\n    expected 3, got 4\n  ```/, "the retry prompt carries the failure itself, not only the check's name (KT-407)");
    const attempts = join(fixture.runDir, "attempts", "KT-301");
    assert.deepEqual(readdirSync(attempts).sort(), ["1", "2"], "the retry has its own attempt directory, so it cannot overwrite attempt 1's transcript or provenance");
    assert.equal(readFileSync(join(attempts, "1", "prompt.md"), "utf8"), "Fix KT-300.", "the first attempt's prompt is kept as it was");
    assert.match(readFileSync(join(attempts, "2", "prompt.md"), "utf8"), /http:\/\/x\/1/);
    const told = readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.feedback");
    assert.equal(told.length, 1, "the feedback is on record, not only inside the retry prompt");
    assert.deepEqual([told[0]!.attempt_no, told[0]!.payload.reason, told[0]!.payload.next_attempt_no, told[0]!.payload.failed], [1, "checks_failed", 2, ["test"]]);
    assert.match(String(told[0]!.payload.text), /http:\/\/x\/1/);
    fixture.cleanup();
  });

  it("waits for the CI's required checks to register before judging them, and feeds their failure back (KT-200)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-305", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-305", harness, registry, {
      requiredChecks: ["python-checks"],
      env: { FAKE_NEW_PR_NUMBER: "11", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[], [{ name: "python-checks", state: "pending" }], [{ name: "python-checks", state: "fail" }], [{ name: "python-checks", state: "pass" }]]) },
    }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 2], "the empty list right after the PR opened was not a pass");
    assert.match(harness.promptsSeen[1]!, /python-checks/, "the CI's failure went back to the agent");
    fixture.cleanup();
  });

  it("halts baseline_failing with no second attempt when every failing CI check fails on the base too (ADR-066 D8)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-307", SCHEDULER_WRITER);
    const asked: string[][] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-307", harness, registry, {
      requiredChecks: ["python-checks", "dashboard-checks"],
      failingOnBase: async (failing) => { asked.push([...failing]); return failing; },
      env: { FAKE_NEW_PR_NUMBER: "13", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "python-checks", state: "fail" }, { name: "dashboard-checks", state: "pass" }]]) },
    }));
    assert.deepEqual(outcome.kind === "halted" && [outcome.reason, outcome.attempts], ["baseline_failing", 1]);
    assert.match(outcome.kind === "halted" ? outcome.detail : "", /python-checks fails the same way on the base branch's own CI run, before this change: fix it on the default branch as a ticket of its own, or stop requiring it in Settings/);
    assert.deepEqual(asked, [["python-checks"]]);
    assert.equal(harness.promptsSeen.length, 1, "the agent is not asked to fix the base");
    fixture.cleanup();
  });

  it("sends only the CI failures the change made, saying which the base fails too", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-308", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-308", harness, registry, {
      requiredChecks: ["python-checks", "dashboard-checks"],
      failingOnBase: async () => ["python-checks"],
      env: { FAKE_NEW_PR_NUMBER: "14", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "python-checks", state: "fail" }, { name: "dashboard-checks", state: "fail", link: "http://ci/7" }], [{ name: "python-checks", state: "pass" }, { name: "dashboard-checks", state: "pass" }]]) },
    }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 2]);
    assert.match(harness.promptsSeen[1]!, /- dashboard-checks \(http:\/\/ci\/7\)[\s\S]*These fail on the base branch too and are not yours to fix: python-checks\./);
    assert.doesNotMatch(harness.promptsSeen[1]!, /- python-checks/, "the base's failure is not listed as the agent's");
    fixture.cleanup();
  });

  it("with no check required, merges past a check that fails on the base too, and does not wait on one still running (ADR-095)", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-505", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-505", new FakeHarnessClient([baseResult()]), registry, {
      failingOnBase: async (failing) => failing,
      env: { FAKE_NEW_PR_NUMBER: "16", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "Deploy Staging", state: "fail" }, { name: "code-tests", state: "pass" }]]) },
    }));
    assert.equal(outcome.kind, "merged", "nothing the policy requires failed, and the failure is the base's");
    const stillRunning = setUp();
    const outcome2 = await runUnitUntilMerged(options(stillRunning, "KT-506", new FakeHarnessClient([baseResult()]), RunRegistry.create(stillRunning.runDir, "unit/KT-506", SCHEDULER_WRITER), {
      maxPolls: 2,
      env: { FAKE_NEW_PR_NUMBER: "17", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "labeler", state: "pending" }, { name: "code-tests", state: "pass" }]]) },
    }));
    assert.equal(outcome2.kind, "merged", "a bot that never finishes is not waited on when nothing is required");
    fixture.cleanup();
    stillRunning.cleanup();
  });

  it("with no check required, still sends the agent a check its change broke", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-507", harness, RunRegistry.create(fixture.runDir, "unit/KT-507", SCHEDULER_WRITER), {
      failingOnBase: async () => [],
      env: { FAKE_NEW_PR_NUMBER: "18", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "code-tests", state: "fail" }], [{ name: "code-tests", state: "pass" }]]) },
    }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 2]);
    assert.match(harness.promptsSeen[1]!, /- code-tests/);
    fixture.cleanup();
  });

  it("waits on a required check that has started for factory.ci_wait_minutes, not the ten minutes given to one that never starts (ADR-095)", async () => {
    const fixture = setUp();
    const running = Array.from({ length: 5 }, () => [{ name: "python-checks", state: "pending" }]);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-508", new FakeHarnessClient([baseResult()]), RunRegistry.create(fixture.runDir, "unit/KT-508", SCHEDULER_WRITER), {
      requiredChecks: ["python-checks"], maxPolls: 2, pollIntervalMs: 1, ciWaitMs: 10,
      env: { FAKE_NEW_PR_NUMBER: "19", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([...running, [{ name: "python-checks", state: "pass" }]]) },
    }));
    assert.equal(outcome.kind, "merged", "five polls of a running check outlast maxPolls 2 but not the CI wait");
    const never = setUp();
    const outcome2 = await runUnitUntilMerged(options(never, "KT-509", new FakeHarnessClient([baseResult()]), RunRegistry.create(never.runDir, "unit/KT-509", SCHEDULER_WRITER), {
      requiredChecks: ["python-checks"], maxPolls: 2, pollIntervalMs: 1, ciWaitMs: 10,
      env: { FAKE_NEW_PR_NUMBER: "20", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[]]) },
    }));
    assert.deepEqual(outcome2.kind === "halted" && outcome2.reason, "checks_unavailable", "a check that never registers is not given the CI wait");
    fixture.cleanup();
    never.cleanup();
  });

  it("polls through the git host failing to answer, and stops typed only when it keeps failing (ADR-095)", async () => {
    const fixture = setUp();
    const blip = await runUnitUntilMerged(options(fixture, "KT-510", new FakeHarnessClient([baseResult()]), RunRegistry.create(fixture.runDir, "unit/KT-510", SCHEDULER_WRITER), {
      requiredChecks: ["python-checks"], maxPolls: 10,
      env: { FAKE_NEW_PR_NUMBER: "21", FAKE_UNREADABLE_POLLS: "2", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "python-checks", state: "pass" }]]) },
    }));
    assert.equal(blip.kind, "merged", "two unanswered polls are a blip");
    const outage = setUp();
    const down = await runUnitUntilMerged(options(outage, "KT-511", new FakeHarnessClient([baseResult()]), RunRegistry.create(outage.runDir, "unit/KT-511", SCHEDULER_WRITER), {
      requiredChecks: ["python-checks"], maxPolls: 10,
      env: { FAKE_NEW_PR_NUMBER: "22", FAKE_UNREADABLE_POLLS: "10", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "python-checks", state: "pass" }]]) },
    }));
    assert.equal(down.kind === "halted" && down.reason, "checks_unavailable");
    assert.match(down.kind === "halted" ? down.detail : "", /did not answer for PR #22's checks 5 times in a row: http_error: 502 Bad Gateway; repair the environment once the host answers again/);
    fixture.cleanup();
    outage.cleanup();
  });

  it("does not wait for a required check the change's files do not start, and still waits for the others (KT-471)", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-471", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-471", new FakeHarnessClient([baseResult()]), registry, {
      requiredChecks: ["python-checks", "types-drift"], notApplicable: () => ["types-drift"], maxPolls: 3,
      env: { FAKE_NEW_PR_NUMBER: "15", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "python-checks", state: "pass" }]]) },
    }));
    assert.equal(outcome.kind, "merged");
    fixture.cleanup();
  });

  it("still halts naming a required check that is applicable and never reported (KT-471)", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-472", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-472", new FakeHarnessClient([baseResult()]), registry, {
      requiredChecks: ["python-checks", "types-drift"], notApplicable: () => ["types-drift"], maxPolls: 3,
      env: { FAKE_NEW_PR_NUMBER: "16", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "lint", state: "pass" }]]) },
    }));
    assert.equal(outcome.kind === "halted" && outcome.reason, "checks_unavailable");
    assert.match(outcome.kind === "halted" ? outcome.detail : "", /never reported the required check python-checks:/);
    assert.doesNotMatch(outcome.kind === "halted" ? outcome.detail : "", /types-drift/);
    fixture.cleanup();
  });

  it("says which required check the PR's CI never reported when the wait runs out", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-306", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-306", new FakeHarnessClient([baseResult()]), registry, {
      requiredChecks: ["python-checks"], maxPolls: 3,
      env: { FAKE_NEW_PR_NUMBER: "12", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "lint", state: "pass" }]]) },
    }));
    assert.equal(outcome.kind === "halted" && outcome.reason, "checks_unavailable");
    assert.match(outcome.kind === "halted" ? outcome.detail : "", /PR #12 never reported the required check python-checks: check that the CI runs on pull requests into the default branch, or stop requiring it in Settings/);
    fixture.cleanup();
  });

  it("HALTs agent_limit on the first attempt the agent's account refuses, without retrying (KT-153)", async () => {
    const fixture = setUp();
    const refused = baseResult({ exit_code: 1, terminal_state: "failed", failure_kind: "usage_limit", final_message: "You've hit your usage limit. Try again at 1:44 PM." });
    const harness = new FakeHarnessClient([refused, baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-310", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(options(fixture, "KT-310", harness, registry, {}));

    assert.deepEqual(outcome.kind === "halted" ? [outcome.reason, outcome.attempts] : outcome, ["agent_limit", 1]);
    if (outcome.kind === "halted") assert.match(outcome.detail, /usage limit.*1:44 PM/);
    assert.equal(harness.promptsSeen.length, 1, "no attempt is spent on an account that refuses work");
    const started = readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.started");
    assert.deepEqual(started.map((e) => (e.payload as { attempt_no: number }).attempt_no), [1], "the attempt is on record from its start (KT-152)");
    const halted = readEventLog(join(fixture.runDir, "events.jsonl")).find((e) => e.type === "unit.halted")!;
    assert.deepEqual((halted.payload as { recovery_actions: string[] }).recovery_actions, ["resume"]);
    fixture.cleanup();
  });

  it("records the PR's http(s) URL on unit.pr_opened, and drops and logs any other scheme (KT-128)", async () => {
    const run = async (url: string) => {
      const fixture = setUp();
      const registry = RunRegistry.create(fixture.runDir, "unit/KT-311", SCHEDULER_WRITER);
      const logged: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string) => (logged.push(String(chunk)), true)) as typeof process.stderr.write;
      try {
        await runUnitUntilMerged(options(fixture, "KT-311", new FakeHarnessClient([baseResult()]), registry, {
          env: { FAKE_NEW_PR_NUMBER: "7", FAKE_NEW_PR_URL: url, FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "test", state: "pass" }]]) },
        }));
      } finally {
        process.stderr.write = write;
      }
      const opened = readEventLog(join(fixture.runDir, "events.jsonl")).find((e) => e.type === "unit.pr_opened")!;
      fixture.cleanup();
      return { payload: opened.payload as { pr_number: number; pr_url?: string }, logged: logged.join("") };
    };
    const good = await run("https://github.com/o/r/pull/7");
    assert.deepEqual(good.payload, { pr_number: 7, pr_url: "https://github.com/o/r/pull/7" });
    const bad = await run("javascript:alert(1)");
    assert.deepEqual(bad.payload, { pr_number: 7 }, "the URL never reaches the event");
    assert.match(bad.logged, /"event":"git\.pr_url_refused"/);
  });

  it("HALTs with attempts_exhausted after checks fail on every attempt", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-302", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-302", harness, registry, {
        env: { FAKE_NEW_PR_NUMBER: "11", FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "test", state: "fail" }]]) },
      }),
    );

    assert.equal(outcome.kind, "halted");
    if (outcome.kind === "halted") assert.equal(outcome.reason, "attempts_exhausted");
    assert.equal(registry.unit("KT-302")?.state, "halted");
    const entries = readHaltLogEntries(fixture.repoRoot);
    assert.equal(entries.length, 1);
    assert.match(entries[0]!, /failure_mode:\s*"attempts_exhausted"/);
    fixture.cleanup();
  });

  it("HALTs with checks_unavailable when the PR check API reports not_configured", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-303", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-303", harness, registry, {
        env: { FAKE_NEW_PR_NUMBER: "12", FAKE_CHECKS_NOT_CONFIGURED: "1" },
      }),
    );

    assert.equal(outcome.kind, "halted");
    if (outcome.kind === "halted") assert.equal(outcome.reason, "checks_unavailable");
    fixture.cleanup();
  });

  it("skips checks entirely and transitions to verifying when the git host has no PR system (git=none)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-304", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(options(fixture, "KT-304", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));

    assert.equal(outcome.kind, "merged");
    assert.equal(registry.unit("KT-304")?.state, "verifying");
    fixture.cleanup();
  });

  it("calls tera_git_pr_merge when autoMerge is true and checks pass", async () => {
    const fixture = setUp();
    const markerFile = join(fixture.repoRoot, "merge-marker.log");
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-305", SCHEDULER_WRITER);

    const outcome = await runUnitUntilMerged(
      options(fixture, "KT-305", harness, registry, {
        autoMerge: true,
        env: {
          FAKE_NEW_PR_NUMBER: "20",
          FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "build", state: "pass" }]]),
          FAKE_MERGE_MARKER_FILE: markerFile,
        },
      }),
    );

    assert.equal(outcome.kind, "merged");
    assert.ok(existsSync(markerFile), "tera_git_pr_merge must have been called");
    const marker = readFileSync(markerFile, "utf8");
    assert.match(marker, /pr=20 strategy=squash/);
    fixture.cleanup();
  });

  it("does not call tera_git_pr_merge when autoMerge is false", async () => {
    const fixture = setUp();
    const markerFile = join(fixture.repoRoot, "merge-marker.log");
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-306", SCHEDULER_WRITER);

    await runUnitUntilMerged(
      options(fixture, "KT-306", harness, registry, {
        autoMerge: false,
        env: {
          FAKE_NEW_PR_NUMBER: "21",
          FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "build", state: "pass" }]]),
          FAKE_MERGE_MARKER_FILE: markerFile,
        },
      }),
    );

    assert.ok(!existsSync(markerFile), "tera_git_pr_merge must not be called when autoMerge is false");
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — honours a person's stop (KT-74, FR-RUN-02, design.md §8.5)", () => {
  const OPERATOR = { kind: "operator" as const, component: "op" };
  /** Stops the unit the way the floor does: from another registry instance, as another process would. */
  const stopFromElsewhere = (runDir: string, unitId: string): void =>
    RunRegistry.resume(runDir).recordHalt(unitId, { code: "operator_stop", recovery: ["resume"] }, OPERATOR);

  it("ends a running attempt within the poll interval, records it as stopped and publishes nothing", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-501", SCHEDULER_WRITER);
    let aborted = false;
    const harness: HarnessClient = {
      run: (_u, _w, _p, _d, signal) => new Promise((_resolve, reject) => {
        setTimeout(() => stopFromElsewhere(fixture.runDir, "KT-501"), 20);
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new AttemptStoppedError());
        });
      }),
      resume: () => Promise.reject(new Error("no resume expected")),
      stop: async () => undefined,
      events: async function* () {},
    };
    // A push would fail with git_error; operator_stop proves publish was never reached.
    const outcome = await runUnitUntilMerged(options(fixture, "KT-501", harness, registry, { stopPollMs: 10, env: { FAKE_PUSH_FAIL: "1" } }));
    assert.deepEqual(outcome, { kind: "halted", attempts: 1, reason: "operator_stop", detail: "a person stopped the unit" });
    assert.equal(aborted, true, "the harness saw the abort");
    const attempts = readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.finished");
    assert.deepEqual(attempts.map((e) => (e.payload as { terminal_state: string }).terminal_state), ["stopped"]);
    assert.equal(registry.unit("KT-501")?.state, "halted");
    fixture.cleanup();
  });

  it("does not publish an attempt that finished just as the unit was stopped", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-502", SCHEDULER_WRITER);
    const inner = new FakeHarnessClient([baseResult()]);
    const harness: HarnessClient = {
      run: async (u, w, p, d) => {
        const r = await inner.run(u, w, p, d);
        stopFromElsewhere(fixture.runDir, "KT-502");
        return r;
      },
      resume: (id, p) => inner.resume(id, p),
      stop: async () => undefined,
      events: async function* () {},
    };
    const outcome = await runUnitUntilMerged(options(fixture, "KT-502", harness, registry, { stopPollMs: 60_000, env: { FAKE_PUSH_FAIL: "1" } }));
    assert.equal(outcome.kind, "halted");
    if (outcome.kind === "halted") assert.equal(outcome.reason, "operator_stop");
    fixture.cleanup();
  });

  it("records an attempt a stop ended as stopped, even when the agent reports the killed turn as failed (rehearsal 4)", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-503", SCHEDULER_WRITER);
    const inner = new FakeHarnessClient([baseResult({ exit_code: 1, terminal_state: "failed" })]);
    const harness: HarnessClient = {
      run: async (u, w, p, d) => {
        stopFromElsewhere(fixture.runDir, "KT-503");
        return inner.run(u, w, p, d);
      },
      resume: (id, p) => inner.resume(id, p),
      stop: async () => undefined,
      events: async function* () {},
    };
    const outcome = await runUnitUntilMerged(options(fixture, "KT-503", harness, registry, { stopPollMs: 60_000 }));
    assert.deepEqual([outcome.kind, outcome.kind === "halted" ? outcome.reason : ""], ["halted", "operator_stop"]);
    const finished = readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.finished");
    assert.deepEqual(finished.map((e) => (e.payload as { terminal_state: string }).terminal_state), ["stopped"]);
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — a turn that ran out of time (ADR-095)", () => {
  it("tries again from the work left in the workspace, telling the agent so, instead of crashing the unit", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult({ exit_code: null, terminal_state: "timed_out" }), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-504", SCHEDULER_WRITER);
    await runUnitUntilMerged(options(fixture, "KT-504", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT }));
    assert.equal(harness.promptsSeen.length, 2);
    assert.match(harness.promptsSeen[1]!, /ran out of its session's time before it finished\. Its changes are still in the workspace/);
    const finished = readEventLog(join(fixture.runDir, "events.jsonl")).filter((e) => e.type === "attempt.finished");
    assert.equal((finished[0]!.payload as { terminal_state: string }).terminal_state, "timed_out");
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — a check whose environment is down halts for repair (KT-199)", () => {
  const ENVIRONMENT = { kind: "environment" as const, detail: "command.backend: not reachable before the check ran: postgres at localhost:5433", gates: ["command.backend"] };
  // The stop as a person reads it; the build that made it is the same in every stop of this process (ADR-097).
  const halts = (registry: RunRegistry, unitId: string) => registry.unitEvents(unitId).filter((e) => e.type === "unit.halted").map((e) => {
    const { factory_build, ...rest } = e.payload as { halt_code: string; gate: string | null; recovery_actions: string[]; factory_build?: string };
    assert.equal(factory_build, factoryBuild());
    return rest;
  });

  it("halts environment_unavailable naming the check, never sending the failure to the agent", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-330", SCHEDULER_WRITER);
    const seen: number[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-330", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async (attempt) => { seen.push(attempt); return ENVIRONMENT; } }));
    assert.deepEqual(outcome.kind === "halted" && [outcome.reason, outcome.attempts], ["environment_unavailable", 1]);
    assert.equal(harness.promptsSeen.length, 1, "no second attempt: the agent cannot start a database");
    assert.deepEqual(halts(registry, "KT-330"), [{ halt_code: "environment_unavailable", gate: "command.backend", loop_count: 1, recovery_actions: ["repair_environment"] }]);
    assert.equal(registry.unitEvents("KT-330").filter((e) => e.type === "attempt.feedback").length, 0);
    fixture.cleanup();
  });

  it("halts baseline_failing, with resume and change_policy as the recoveries, when every failure is the base's (ADR-066 D8, KT-202)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-334", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-334", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => ({ kind: "baseline", detail: "command.backend fails the same way on the base", gates: ["command.backend"] }) }));
    assert.deepEqual(outcome.kind === "halted" && [outcome.reason, outcome.attempts], ["baseline_failing", 1]);
    assert.equal(harness.promptsSeen.length, 1, "the agent is not asked to fix what it did not break");
    assert.deepEqual(halts(registry, "KT-334"), [{ halt_code: "baseline_failing", gate: "command.backend", loop_count: 1, recovery_actions: ["resume", "change_policy"] }]);
    fixture.cleanup();
  });

  it("after a repair, checks the last commit again first and publishes it with no new attempt when it passes", async () => {
    const fixture = setUp();
    writeFileSync(join(fixture.repoRoot, "work.ts"), "export {};\n");
    spawnSync("git", ["add", "-A"], { cwd: fixture.repoRoot });
    spawnSync("git", ["commit", "-q", "-m", "the last attempt's commit"], { cwd: fixture.repoRoot });
    const harness = new FakeHarnessClient([]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-331", SCHEDULER_WRITER);
    const seen: number[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-331", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, recheckFirst: true, verify: async (attempt) => { seen.push(attempt); return { kind: "passed" }; } }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 0], "no agent attempt spent");
    assert.deepEqual(seen, [0], "checked once, as the last attempt's commit");
    assert.equal(harness.promptsSeen.length, 0);
    assert.equal(registry.unit("KT-331")?.attempts_count, 0);
    fixture.cleanup();
  });

  it("after a repair, scans the last commit again first: a secret still found stops it before any check or push", async () => {
    const fixture = setUp();
    spawnSync("git", ["checkout", "-q", "-b", "unit/KT-335"], { cwd: fixture.repoRoot });
    writeFileSync(join(fixture.repoRoot, "config.ts"), `export const token = "ghp_${"Q".repeat(36)}";\n`);
    spawnSync("git", ["add", "config.ts"], { cwd: fixture.repoRoot });
    spawnSync("git", ["commit", "-q", "-m", "the last attempt's commit"], { cwd: fixture.repoRoot });
    const harness = new FakeHarnessClient([]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-335", SCHEDULER_WRITER);
    let verified = false;
    const outcome = await runUnitUntilMerged(options(fixture, "KT-335", harness, registry, { recheckFirst: true, env: { FAKE_PUSH_FAIL: "1" }, verify: async () => { verified = true; return { kind: "passed" }; } }));
    assert.deepEqual(outcome.kind === "halted" && [outcome.reason, outcome.attempts], ["secret_detected", 0]);
    assert.equal(verified, false, "nothing is checked, so nothing is published");
    assert.equal(harness.promptsSeen.length, 0);
    assert.deepEqual(halts(registry, "KT-335").map((h) => h.recovery_actions), [["correct_input", "repair_environment"]], "a scan that was wrong can be repaired by upgrading it");
    fixture.cleanup();
  });

  it("after a repair, halts again with no attempt while the service is still down", async () => {
    const fixture = setUp();
    writeFileSync(join(fixture.repoRoot, "work.ts"), "export {};\n");
    spawnSync("git", ["add", "-A"], { cwd: fixture.repoRoot });
    spawnSync("git", ["commit", "-q", "-m", "the last attempt's commit"], { cwd: fixture.repoRoot });
    const harness = new FakeHarnessClient([]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-332", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-332", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, recheckFirst: true, verify: async () => ENVIRONMENT }));
    assert.deepEqual(outcome.kind === "halted" && [outcome.reason, outcome.attempts], ["environment_unavailable", 0]);
    assert.equal(harness.promptsSeen.length, 0);
    fixture.cleanup();
  });

  it("after a repair, sends a real failure of the last commit to the agent as its next attempt's feedback, attempts counting on", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-333", SCHEDULER_WRITER);
    const first = await runUnitUntilMerged(options(fixture, "KT-333", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => ENVIRONMENT }));
    assert.equal(first.kind === "halted" && first.reason, "environment_unavailable");
    recoverUnit(registry, "KT-333", "repair_environment", { haltCode: "environment_unavailable", environmentFingerprintChanged: true });
    assert.equal(registry.unit("KT-333")?.state, "building", "repair re-enters the station it halted from");
    const answers: VerifyAnswer[] = [{ kind: "failed", feedback: "### command.backend failed\n\nAssertionError: expected 3 orders", gates: ["command.backend"] }, { kind: "passed" }];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-333", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, recheckFirst: true, verify: async () => answers.shift()! }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 1]);
    assert.match(harness.promptsSeen[1]!, /expected 3 orders/, "the first new attempt is told what failed");
    assert.equal(registry.unit("KT-333")?.attempts_count, 2, "the repair spent no attempt; the one real retry did");
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — the loop owns each attempt's commit (KT-416)", () => {
  it("takes a commit the agent made itself as its attempt's work, never as no change, and records it (KT-416)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => {
      writeFileSync(join(worktree, `self-${call}.ts`), "export {};\n");
      if (call === 2) {
        spawnSync("git", ["add", "-A"], { cwd: worktree });
        spawnSync("git", ["commit", "-q", "-m", "agent: my own fix"], { cwd: worktree });
      }
    };
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-416-A", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [{ kind: "failed", feedback: "### command.unit failed", gates: ["command.unit"] }, { kind: "passed" }];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-416-A", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => answers.shift()! }));
    assert.equal(outcome.kind, "merged", "not halted no_progress");
    assert.equal(spawnSync("git", ["log", "-1", "--format=%s"], { cwd: fixture.repoRoot, encoding: "utf8" }).stdout.trim(), "agent: my own fix", "its commit left as it made it");
    fixture.cleanup();
  });

  it("numbers the commit as the run counts attempts, so a unit continued after a recovery does not start again at 1", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-416-B", SCHEDULER_WRITER);
    await runUnitUntilMerged(options(fixture, "KT-416-B", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 1, verify: async () => ({ kind: "failed", feedback: "x", gates: ["command.unit"] }) }));
    recoverUnit(registry, "KT-416-B", "change_policy", { haltCode: "attempts_exhausted", policyDigestChanged: true });
    await runUnitUntilMerged(options(fixture, "KT-416-B", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 1, verify: async () => ({ kind: "passed" }) }));
    const subjects = spawnSync("git", ["log", "--format=%s", "main..HEAD"], { cwd: fixture.repoRoot, encoding: "utf8" }).stdout.trim().split("\n");
    // The branch holds one commit, the verified tree; each attempt is kept on the machine, numbered as the run counts them.
    assert.deepEqual(subjects, ["KT-416-B: fix it (attempt 2)"]);
    const kept = spawnSync("git", ["log", "--no-walk", "--format=%s", "--glob=refs/terafactory/attempts/KT-416-B/*"], { cwd: fixture.repoRoot, encoding: "utf8" }).stdout.trim().split("\n").sort();
    assert.deepEqual(kept, ["KT-416-B: fix it (attempt 1)", "KT-416-B: fix it (attempt 2)"]);
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — the same failure twice in a row (ACQA-12)", () => {
  // Each attempt writes something new, so it is never "no change": the failure just does not move.
  const changing = (): FakeHarnessClient => {
    const harness = new FakeHarnessClient([baseResult(), baseResult(), baseResult(), baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => writeFileSync(join(worktree, `try-${call}.ts`), `export const n = ${call};\n`);
    return harness;
  };
  const feedbackOf = (runDir: string, unitId: string) => readEventLog(join(runDir, "events.jsonl")).filter((e) => e.unit_id === unitId && e.type === "attempt.feedback").map((e) => e.payload as { cause?: string; reason: string });

  it("stops the unit for a person instead of spending the attempts it has left, and says what it was", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ACQA-12", SCHEDULER_WRITER);
    let n = 0;
    // The same words each time, but for numbers that differ from one run to the next.
    const verify = async (): Promise<VerifyAnswer> => ({ kind: "failed", feedback: `### command.docs failed\n\nAC-3: expected a file about the guide, found nothing (searched 14 files in ${++n}.3s)`, gates: ["command.docs"] });
    const outcome = await runUnitUntilMerged(options(fixture, "ACQA-12", changing(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 5, repeatFailureLimit: 2, verify }));
    assert.equal(outcome.kind, "halted");
    assert.equal(outcome.kind === "halted" && outcome.reason, "no_progress");
    assert.equal(outcome.attempts, 2, "two attempts, not five");
    assert.match(outcome.kind === "halted" ? outcome.detail : "", /same failure on 2 attempts in a row[\s\S]*found nothing/);
    fixture.cleanup();
  });

  it("goes on while the failure changes, and labels what each rejection was", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ACQA-13", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [
      { kind: "failed", feedback: "AC-1 failed: expected 3, found 2", gates: ["holdout.acceptance"] },
      { kind: "failed", feedback: "AC-2 failed: expected 'ok', found 'err'", gates: ["holdout.acceptance"], inspectorFault: "AC-2 imports nothing anyone named" },
      { kind: "passed" },
    ];
    const outcome = await runUnitUntilMerged(options(fixture, "ACQA-13", changing(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 5, repeatFailureLimit: 2, verify: async () => answers.shift()! }));
    assert.equal(outcome.kind, "merged");
    assert.deepEqual(feedbackOf(fixture.runDir, "ACQA-13").map((f) => [f.reason, f.cause]), [["gates_failed", "change"], ["gates_failed", "inspector"]]);
    fixture.cleanup();
  });

  it("is off at 0", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ACQA-14", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "ACQA-14", changing(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, repeatFailureLimit: 0, verify: async () => ({ kind: "failed", feedback: "same", gates: ["command.test"] }) }));
    assert.equal(outcome.kind === "halted" && outcome.reason, "attempts_exhausted");
    fixture.cleanup();
  });

  // ADR-097 (QA tera-demo-boutique #2): hidden tests the builder could not pass never stop the unit before its pull request.
  it("takes a unit whose only failures are hidden tests on to its pull request, for the certificate to judge", async () => {
    for (const [unit, limit, attempts] of [["ADR-097-repeat", 2, 2], ["ADR-097-last", 0, 3]] as const) {
      const fixture = setUp();
      const registry = RunRegistry.create(fixture.runDir, `unit/${unit}`, SCHEDULER_WRITER);
      let n = 0;
      const outcome = await runUnitUntilMerged(options(fixture, unit, changing(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, repeatFailureLimit: limit, verify: async () => ({ kind: "failed", feedback: `- 2-AC6: expected a pass line (${++n})`, gates: ["holdout.acceptance"], criteria: ["2-AC6"] }) }));
      assert.deepEqual([outcome.kind, outcome.attempts], ["merged", attempts], unit);
      assert.equal(registry.unitEvents(unit).some((e) => e.type === "unit.halted"), false, unit);
      fixture.cleanup();
    }
  });
});

describe("runUnitUntilMerged — a session cut short by its own limit carries on (ADR-097)", () => {
  it("tells the next turn to carry on from where it stopped, not to try another approach", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult({ exit_code: 1, terminal_state: "max_turn_requests" }), baseResult()]);
    harness.onRun = (worktree, call) => writeFileSync(join(worktree, `try-${call}.ts`), `export const n = ${call};\n`);
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-cut", SCHEDULER_WRITER);
    await runUnitUntilMerged(options(fixture, "ADR-097-cut", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => ({ kind: "passed" }) }));
    assert.match(harness.promptsSeen[1]!, /reached its turn requests limit before it finished[\s\S]*carry on from where it stopped/);
    assert.doesNotMatch(harness.promptsSeen[1]!, /different approach/);
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — a CI job the git host never started (ADR-097)", () => {
  it("stops checks_unavailable with the host's words and sends the builder nothing", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-unstarted", SCHEDULER_WRITER);
    const words = "The job was not started because recent account payments have failed or your spending limit needs to be increased.";
    const outcome = await runUnitUntilMerged(options(fixture, "ADR-097-unstarted", harness, registry, {
      env: { ...process.env, FAKE_PR_CHECKS_SEQUENCE: JSON.stringify([[{ name: "code-tests", state: "fail" }]]) },
      requiredChecks: ["code-tests"], maxAttempts: 3, pollIntervalMs: 1, maxPolls: 2,
      failureDetails: async (names) => names.map((name) => ({ name, link: null, log_tail: words, failed_tests: [], not_started: words })),
    }));
    assert.equal(outcome.kind === "halted" && outcome.reason, "checks_unavailable");
    assert.match(outcome.kind === "halted" ? outcome.detail : "", /did not start or did not finish running code-tests[\s\S]*spending limit[\s\S]*nothing in the change was run/);
    assert.equal(harness.promptsSeen.length, 1, "no attempt was spent on it");
    assert.equal(registry.unitEvents("ADR-097-unstarted").filter((e) => e.type === "attempt.feedback").length, 0);
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — a retry continues the builder's session (KT-403)", () => {
  const failedOnce = (): (() => Promise<VerifyAnswer>) => {
    const answers: VerifyAnswer[] = [{ kind: "failed", feedback: "### command.unit failed\n\nAssertionError: expected 3 orders", gates: ["command.unit"] }, { kind: "passed" }];
    return async () => answers.shift()!;
  };

  it("sends the continued session only what failed, not the ticket's whole prompt again", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-403", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-403", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: failedOnce() }));
    assert.equal(outcome.kind, "merged");
    assert.equal(harness.promptsSeen[0], "Fix KT-300.");
    assert.match(harness.promptsSeen[1]!, /expected 3 orders/);
    assert.doesNotMatch(harness.promptsSeen[1]!, /Fix KT-300\./, "the session already holds the ticket");
    fixture.cleanup();
  });

  it("starts a fresh session with the whole prompt and the feedback when the old one cannot be loaded", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.resume = async () => { throw new Error("session/load: no such session"); };
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-403-FRESH", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-403-FRESH", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: failedOnce() }));
    assert.equal(outcome.kind, "merged");
    assert.match(harness.promptsSeen[1]!, /^Fix KT-300\.[\s\S]*expected 3 orders/);
    fixture.cleanup();
  });
});

describe("runUnitUntilMerged — a unit back at work picks up where it stopped (KT-405)", () => {
  it("passes committed work straight to its PR with no builder attempt, after any recovery or a worker restart (ACQA-101)", async () => {
    const fixture = setUp();
    writeFileSync(join(fixture.repoRoot, "work.ts"), "export {};\n");
    spawnSync("git", ["add", "-A"], { cwd: fixture.repoRoot });
    spawnSync("git", ["commit", "-q", "-m", "the attempt that passed its gates"], { cwd: fixture.repoRoot });
    const harness = new FakeHarnessClient([]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-405", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "KT-405", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, recheckFirst: true, verify: async () => ({ kind: "passed" }) }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 0]);
    assert.equal(harness.promptsSeen.length, 0, "no session started");
    assert.equal(registry.unit("KT-405")?.attempts_count, 0, "the attempt count does not rise");
    fixture.cleanup();
  });

  it("goes straight to its agent when nothing was committed yet: there is nothing to check", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-405-EMPTY", SCHEDULER_WRITER);
    const seen: number[] = [];
    await runUnitUntilMerged(options(fixture, "KT-405-EMPTY", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, recheckFirst: true, verify: async (attempt) => { seen.push(attempt); return { kind: "passed" }; } }));
    assert.equal(seen.includes(0), false, "no check of the base as if it were the unit's work");
    assert.equal(harness.promptsSeen.length, 1);
    fixture.cleanup();
  });
});

type VerifyAnswer = Awaited<ReturnType<NonNullable<RunUntilMergedOptions["verify"]>>>;

describe("runUnitUntilMerged — an attempt that changes nothing after a failure (KT-391, KT-392, KT-394)", () => {
  const halts = (registry: RunRegistry, unitId: string) => registry.unitEvents(unitId).filter((e) => e.type === "unit.halted").map((e) => {
    const { factory_build, ...rest } = e.payload as { halt_code: string; recovery_actions: string[]; factory_build?: string };
    assert.equal(factory_build, factoryBuild());
    return rest;
  });
  const HOLDOUT_FAIL: VerifyAnswer = { kind: "failed", feedback: "### Acceptance criteria an independent inspection found unmet\n\n- AC-1: ...\n  It raised TypeError: 'NoneType' object is not callable", gates: ["holdout.acceptance"] };
  /** The agent writes on its first run only, then answers without touching the worktree, as ACQA-101's builder did. */
  const writesOnce = (results: HarnessClientResult[]): FakeHarnessClient => {
    const h = new FakeHarnessClient(results);
    h.onRun = (worktree, call) => { if (call === 1) writeFileSync(join(worktree, "work.ts"), "export {};\n"); };
    return h;
  };

  it("stops no_progress instead of checking an unchanged commit again, when the failure was a check's", async () => {
    const fixture = setUp();
    const harness = writesOnce([baseResult(), baseResult({ final_message: "The code already meets the ticket; nothing to change." }), baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-391", SCHEDULER_WRITER);
    const seen: number[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-391", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 5, verify: async (attempt) => { seen.push(attempt); return { kind: "failed", feedback: "### command.test failed", gates: ["command.test"] }; } }));
    assert.deepEqual(outcome.kind === "halted" && [outcome.reason, outcome.attempts], ["no_progress", 2]);
    assert.deepEqual(seen, [1], "the unchanged commit is not checked again");
    assert.equal(harness.promptsSeen.length, 2, "no third attempt of the same work");
    assert.deepEqual(halts(registry, "KT-391"), [{ halt_code: "no_progress", gate: "command.test", loop_count: 2, recovery_actions: ["correct_input", "change_policy", "repair_environment"] } as never]);
    assert.match(readHaltLogEntries(fixture.repoRoot).join("\n"), /changed nothing[\s\S]*The builder said: The code already meets the ticket/);
    fixture.cleanup();
  });

  it("puts the builder's account to the inspector when the failure was the inspection's, and opens the pull request on the tests it keeps (ADR-097)", async () => {
    const fixture = setUp();
    const harness = writesOnce([baseResult(), baseResult({ final_message: "The traceback comes from the test client, not the discovery code." })]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-392", SCHEDULER_WRITER);
    const objections: { from: string; text: string }[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-392", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 5, verify: async () => HOLDOUT_FAIL, disputeInspection: async (o) => { objections.push(o); return "kept"; } }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 2], "the certificate, not a stop, says what the kept tests found");
    assert.deepEqual(objections.map((o) => o.from), ["stuck"]);
    assert.match(objections[0]!.text, /comes from the test client[\s\S]*The failure it was shown:[\s\S]*NoneType/);
    fixture.cleanup();
  });

  it("checks the same commit against revised proofs, spending no builder attempt on them, and goes on", async () => {
    const fixture = setUp();
    const harness = writesOnce([baseResult(), baseResult({ final_message: "Nothing to change." })]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-393", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [HOLDOUT_FAIL, { kind: "passed" }];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-393", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 5, verify: async () => answers.shift()!, disputeInspection: async () => "revised" }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 2]);
    assert.equal(harness.promptsSeen.length, 2);
    fixture.cleanup();
  });

  it("puts the dispute to the inspector when a recovered run's only attempt changes nothing, and goes on to the pull request either way (ACQA-101, ADR-097)", async () => {
    for (const [answer, expected] of [["revised", "merged"], ["kept", "merged"]] as const) {
      const fixture = setUp();
      writeFileSync(join(fixture.repoRoot, "work.ts"), "export {};\n");
      spawnSync("git", ["add", "-A"], { cwd: fixture.repoRoot });
      spawnSync("git", ["commit", "-q", "-m", "the run before's commit"], { cwd: fixture.repoRoot });
      const harness = new FakeHarnessClient([baseResult({ final_message: "The TypeError comes from the test's fake database, not the code." })]);
      harness.onRun = () => undefined;
      const registry = RunRegistry.create(fixture.runDir, `unit/KAN-${answer}`, SCHEDULER_WRITER);
      const answers: VerifyAnswer[] = [HOLDOUT_FAIL, { kind: "passed" }];
      const objections: string[] = [];
      const outcome = await runUnitUntilMerged(options(fixture, `KAN-${answer}`, harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 1, verify: async () => answers.shift()!, disputeInspection: async (o) => { objections.push(o.from); return answer; } }));
      assert.equal(outcome.kind === "halted" ? outcome.reason : outcome.kind, expected, answer);
      assert.deepEqual(objections, ["stuck"], "not attempts_exhausted: the inspector was asked first");
      fixture.cleanup();
    }
  });

  it("sends proofs that error the same way before and after the change to the inspector before the builder hears of them", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult()]);
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-394", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [{ ...HOLDOUT_FAIL, testFault: "- holdout/AC-1_test.py (AC-1) fails the same way before and after the change" }, { kind: "passed" }];
    const objections: string[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-394", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => answers.shift()!, disputeInspection: async (o) => { objections.push(o.from); return "revised"; } }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 1], "one attempt: the revised proofs passed on its commit");
    assert.deepEqual(objections, ["test_error"]);
    assert.equal(registry.unitEvents("KT-394").filter((e) => e.type === "attempt.feedback").length, 0, "the builder was never told of the broken proof");
    fixture.cleanup();
  });

  it("tells the builder a proof the inspector kept, after it errored in its own code, is the change's to fix (boutique #20)", async () => {
    const fixture = setUp();
    const harness = new FakeHarnessClient([baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => writeFileSync(join(worktree, `try-${call}.ts`), `export const n = ${call};\n`);
    const registry = RunRegistry.create(fixture.runDir, "unit/B-20", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [{ ...HOLDOUT_FAIL, testFault: "- holdout/AC-4.test.js (AC-4) raised an error in its own code, not in an assertion" }, { kind: "passed" }];
    await runUnitUntilMerged(options(fixture, "B-20", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, verify: async () => answers.shift()!, disputeInspection: async () => "kept" }));
    const told = registry.unitEvents("B-20").filter((e) => e.type === "attempt.feedback").map((e) => (e.payload as { cause?: string }).cause);
    assert.deepEqual(told, ["change"]);
    fixture.cleanup();
  });

  // (ACQA-124): a hidden test that fails the same way on two attempts, with a change between them, is rechecked once.
  const changingBuilder = (): FakeHarnessClient => {
    const harness = new FakeHarnessClient([baseResult(), baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => writeFileSync(join(worktree, `try-${call}.ts`), `export const n = ${call};\n`);
    return harness;
  };
  const SAME_AGAIN: VerifyAnswer = { kind: "failed", feedback: "### Acceptance criteria an independent inspection found unmet\n\n- AC-2: expected 6, got 5", gates: ["holdout.acceptance"] };

  it("has the inspector recheck a proof that fails the same way twice, and runs a corrected one on the same commit without another builder attempt", async () => {
    const fixture = setUp();
    const harness = changingBuilder();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-485a", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [SAME_AGAIN, SAME_AGAIN, { kind: "passed" }];
    const objections: Objection[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-485a", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, verify: async () => answers.shift()!, disputeInspection: async (o) => { objections.push(o); return "revised"; } }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 2], "the corrected proof passed on the second attempt's commit: no third attempt");
    assert.deepEqual(objections.map((o) => [o.from, o.text]), [["repeated", SAME_AGAIN.kind === "failed" ? SAME_AGAIN.feedback : ""]], "put to the inspector with what the proof observed");
    assert.equal(registry.unitEvents("KT-485a").filter((e) => e.type === "attempt.feedback").length, 1, "the builder heard of the failure once, before the recheck");
    fixture.cleanup();
  });

  it("tells the builder when the inspector rechecked the proof and kept it, and goes on as before", async () => {
    const fixture = setUp();
    const harness = changingBuilder();
    const registry = RunRegistry.create(fixture.runDir, "unit/KT-485b", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [SAME_AGAIN, SAME_AGAIN, { kind: "passed" }];
    const objections: string[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "KT-485b", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, verify: async () => answers.shift()!, disputeInspection: async (o) => { objections.push(o.from); return "kept"; } }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 3]);
    assert.deepEqual(objections, ["repeated"]);
    const told = registry.unitEvents("KT-485b").filter((e) => e.type === "attempt.feedback").map((e) => String((e.payload as { text: string }).text));
    assert.equal(told.length, 2);
    assert.doesNotMatch(told[0]!, /worked this failing proof through/);
    assert.match(told[1]!, /The inspector worked this failing proof through against the ticket after it failed the same way twice, and kept it/);
    fixture.cleanup();
  });

  // ADR-097 (QA tera-demo-boutique #2): the same failure with other timings and ids is the same failure.
  it("rechecks a proof that fails the same way with only its run's timings and ids changed", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-noise", SCHEDULER_WRITER);
    const at = (ms: string, epoch: string, pid: number): VerifyAnswer => ({ kind: "failed", feedback: `- 2-AC6: npm test exited null\n{"severity":"info","time":${epoch},"pid":${pid}}\n✔ charges a card (${ms}ms)`, gates: ["holdout.acceptance"] });
    const answers: VerifyAnswer[] = [at("8.445303", "1792108797184", 36), at("7.1", "1792109900000", 41), { kind: "passed" }];
    const objections: string[] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "ADR-097-noise", changingBuilder(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, verify: async () => answers.shift()!, disputeInspection: async (o) => { objections.push(o.from); return "revised"; } }));
    assert.deepEqual([outcome.kind, objections], ["merged", ["repeated"]]);
    fixture.cleanup();
  });

  it("does not recheck a proof whose failure changed between attempts, or a failure that is not a proof's", async () => {
    for (const [unit, answers] of [
      ["KT-485c", [SAME_AGAIN, { kind: "failed", feedback: "### Acceptance criteria an independent inspection found unmet\n\n- AC-2: expected 6, got 7", gates: ["holdout.acceptance"] }, { kind: "passed" }]],
      ["KT-485d", [{ kind: "failed", feedback: "command.lint failed", gates: ["command.lint"] }, { kind: "failed", feedback: "command.lint failed", gates: ["command.lint"] }, { kind: "passed" }]],
    ] as const) {
      const fixture = setUp();
      const registry = RunRegistry.create(fixture.runDir, `unit/${unit}`, SCHEDULER_WRITER);
      const queue: VerifyAnswer[] = [...answers];
      const objections: string[] = [];
      const outcome = await runUnitUntilMerged(options(fixture, unit, changingBuilder(), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, verify: async () => queue.shift()!, disputeInspection: async (o) => { objections.push(o.from); return "revised"; } }));
      assert.deepEqual([outcome.kind, outcome.attempts, objections], ["merged", 3, []], unit);
      fixture.cleanup();
    }
  });

  // ADR-097: a hidden test the inspector keeps after it failed the same way twice is shown to the builder, and marked.
  it("shows the builder a hidden test the inspector kept after it failed the same way twice, and records which", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-reveal", SCHEDULER_WRITER);
    const answers: VerifyAnswer[] = [{ ...SAME_AGAIN, criteria: ["AC-2"] } as VerifyAnswer, { ...SAME_AGAIN, criteria: ["AC-2"] } as VerifyAnswer, { kind: "passed" }];
    const asked: string[][] = [];
    const outcome = await runUnitUntilMerged(options(fixture, "ADR-097-reveal", changingBuilder(), registry, {
      gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 3, verify: async () => answers.shift()!, disputeInspection: async () => "kept",
      revealProofs: async (ids) => { asked.push([...ids]); return { text: "#### AC-2 (`holdout/AC-2.test.ts`)\nexpect(total()).toBe(6)", revealed: ids }; },
    }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 3]);
    assert.deepEqual(asked, [["AC-2"]]);
    const feedback = registry.unitEvents("ADR-097-reveal").filter((e) => e.type === "attempt.feedback").map((e) => e.payload as { text: string; revealed?: string[] });
    assert.equal(feedback[0]!.revealed, undefined, "the first failure shows nothing");
    assert.deepEqual(feedback[1]!.revealed, ["AC-2"]);
    assert.match(feedback[1]!.text, /expect\(total\(\)\)\.toBe\(6\)/);
    fixture.cleanup();
  });

  // ADR-097: the round a builder spent on a hidden test the inspector then corrected is not charged to it.
  it("gives the builder back the round it spent on a hidden test the inspector corrected", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-refund", SCHEDULER_WRITER);
    const harness = new FakeHarnessClient([baseResult(), baseResult(), baseResult()]);
    harness.onRun = (worktree, call) => writeFileSync(join(worktree, `try-${call}.ts`), `export const n = ${call};\n`);
    const other: VerifyAnswer = { kind: "failed", feedback: "- AC-1: expected 2, got 1", gates: ["holdout.acceptance"] };
    const answers: VerifyAnswer[] = [SAME_AGAIN, SAME_AGAIN, other, { kind: "passed" }];
    const outcome = await runUnitUntilMerged(options(fixture, "ADR-097-refund", harness, registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, maxAttempts: 2, verify: async () => answers.shift()!, disputeInspection: async () => "revised" }));
    assert.equal(outcome.kind, "merged", "with two attempts charged, a third builder round still ran");
    assert.equal(harness.promptsSeen.length, 3);
    fixture.cleanup();
  });

  // ADR-097: hidden tests that cannot run go back to the inspector to make runnable; failing that, the pull request opens anyway.
  it("puts hidden tests that could not run to the inspector, and opens the pull request when they still cannot", async () => {
    for (const [answer, objectionsSeen] of [["revised", ["environment"]], ["kept", ["environment"]]] as const) {
      const fixture = setUp();
      const registry = RunRegistry.create(fixture.runDir, `unit/ADR-097-env-${answer}`, SCHEDULER_WRITER);
      const stuck: VerifyAnswer = { kind: "environment", detail: "the sandbox could not run the inspection's tests: 2-AC1 (installing the dependencies failed)", gates: ["holdout.acceptance"] };
      const answers: VerifyAnswer[] = answer === "revised" ? [stuck, { kind: "passed" }] : [stuck, stuck];
      const objections: string[] = [];
      const outcome = await runUnitUntilMerged(options(fixture, `ADR-097-env-${answer}`, new FakeHarnessClient([baseResult()]), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => answers.shift()!, disputeInspection: async (o) => { objections.push(o.from); return answer; } }));
      assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 1], answer);
      assert.deepEqual(objections, objectionsSeen, answer);
      fixture.cleanup();
    }
  });

  it("still stops for an environment the project's own checks need (KT-199)", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-env-checks", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "ADR-097-env-checks", new FakeHarnessClient([baseResult()]), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => ({ kind: "environment", detail: "command.test: postgres is not reachable", gates: ["command.test"] }) }));
    assert.equal(outcome.kind === "halted" && outcome.reason, "environment_unavailable");
    fixture.cleanup();
  });

  // ADR-097 (superseded): criteria the inspection could not prove go on the certificate as unproven; the pull request opens.
  it("opens the pull request when the inspection could not prove the criteria, instead of stopping before it", async () => {
    const fixture = setUp();
    const registry = RunRegistry.create(fixture.runDir, "unit/ADR-097-unprovable", SCHEDULER_WRITER);
    const outcome = await runUnitUntilMerged(options(fixture, "ADR-097-unprovable", new FakeHarnessClient([baseResult()]), registry, { gitImpl: "none", terafactoryRoot: REAL_TERAFACTORY_ROOT, verify: async () => ({ kind: "unprovable", detail: "the inspection could not prove the ticket's criteria (inspection.criteria_dropped)", gates: ["holdout.acceptance"] }) }));
    assert.deepEqual([outcome.kind, outcome.attempts], ["merged", 1]);
    fixture.cleanup();
  });
});
