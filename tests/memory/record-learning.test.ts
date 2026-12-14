// W12-MEM-001, FR-LEARN-01, design.md §19.3, guardrails.md §8 —
// the learn step on every terminal outcome: a validated, redacted delta
// or a typed failure, never an exception and never silence.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { recordLearning, redactDelta, validateDelta } from "../../cli/src/memory/record-learning.ts";
import type { RunDelta } from "../../cli/src/memory/learn.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const SECRET = "ghp_" + "S".repeat(36);

function delta(overrides: Partial<RunDelta> = {}): RunDelta {
  return { workflow: "unit", traceId: "trace-1", date: "2026-09-25", outcome: "PASS", notes: "built", ...overrides };
}

// The deltas' own day, so the learn step's 30-day archiving never depends on when the suite runs.
const NOW = { now: new Date("2026-09-25T12:00:00Z") };

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "tera-learn-"));
}

describe("recordLearning", () => {
  it("writes a redacted delta for a PASS and for a HALT", () => {
    const root = tempRoot();
    try {
      const pass = recordLearning({ consumerRoot: root, delta: delta(), options: NOW });
      assert.equal(pass.kind, "recorded");
      const halt = recordLearning({ consumerRoot: root, delta: delta({ traceId: "trace-2", outcome: "HALT", failureMode: "git_error", notes: `push failed with token=${SECRET}` }), options: NOW });
      assert.equal(halt.kind, "recorded");
      const memory = readFileSync(join(root, "AGENTS.memory.md"), "utf8");
      assert.match(memory, /unit — 2026-09-25 — trace-1/);
      assert.match(memory, /Outcome: HALT\(git_error\)/);
      assert.equal(memory.includes(SECRET), false);
      assert.match(memory, /\[REDACTED\]/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses an invalid delta with learn.invalid_delta and writes nothing", () => {
    const root = tempRoot();
    try {
      const result = recordLearning({ consumerRoot: root, delta: delta({ outcome: "HALT" }), options: NOW });
      assert.equal(result.kind, "failed");
      assert.equal(result.kind === "failed" && result.failure_mode, "learn.invalid_delta");
      assert.deepEqual(readdirSync(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a write failure as learn.write_failed instead of throwing", () => {
    const root = tempRoot();
    try {
      mkdirSync(join(root, "AGENTS.memory.md"));
      const result = recordLearning({ consumerRoot: root, delta: delta(), options: NOW });
      assert.equal(result.kind === "failed" && result.failure_mode, "learn.write_failed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("validateDelta / redactDelta", () => {
  it("names every problem", () => {
    const problems = validateDelta({ workflow: "Unit X", traceId: " ", date: "25/09/2026", outcome: "MAYBE" as never, durationMinutes: -1, tokensUsed: Number.NaN });
    assert.equal(problems.length, 6, problems.join("\n"));
    assert.deepEqual(validateDelta(delta()), []);
    assert.deepEqual(validateDelta(delta({ outcome: "FAIL", failureMode: "tests_failed" })), []);
    assert.deepEqual(validateDelta(delta({ outcome: "NOT_RUN" })), []);
    assert.equal(validateDelta(delta({ outcome: "HALT" })).length, 1);
  });

  it("redacts every free-text field", () => {
    const r = redactDelta(delta({ failureMode: SECRET, notes: SECRET, decisions: [SECRET], newPatterns: [SECRET], newAntiPatterns: [SECRET] }));
    assert.equal(JSON.stringify(r).includes(SECRET), false);
  });
});

function learnEvents(root: string): { type: string; payload: Record<string, unknown> }[] {
  const runs = join(runtimeDir(root), "runs");
  return readdirSync(runs).flatMap((run) =>
    readEventLog(join(runs, run, "events.jsonl")).filter((e) => e.type.startsWith("learn.")).map((e) => ({ type: e.type, payload: e.payload as Record<string, unknown> })));
}

describe("the loop learns on every terminal outcome", () => {
  it("a halted unit records a HALT delta and learn.delta_written", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/seeded-failures/template-error"));
    try {
      const summary = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
      assert.equal(summary.dispatched[0]!.kind, "halted");
      assert.deepEqual(summary.learnFailures, []);
      assert.match(readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8"), /Outcome: HALT\(input_invalid\)/);
      const events = learnEvents(repo.root);
      assert.deepEqual(events.map((e) => [e.type, e.payload.terminal_outcome]), [["learn.delta_written", "HALT"]]);
    } finally {
      repo.cleanup();
    }
  });

  it("a unit the none agent brings to verifying records NOT_RUN, never PASS", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/demo-spec"));
    try {
      const summary = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
      assert.ok(summary.dispatched.length > 0);
      for (const r of summary.dispatched) assert.equal(r.kind, "verifying");
      const events = learnEvents(repo.root);
      assert.equal(events.length, summary.dispatched.length);
      assert.ok(events.every((e) => e.type === "learn.delta_written" && e.payload.terminal_outcome === "NOT_RUN"));
      const memory = readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8");
      assert.match(memory, /Outcome: NOT_RUN/);
      assert.doesNotMatch(memory, /Outcome: PASS/);
    } finally {
      repo.cleanup();
    }
  });

  it("a unit an agent built and the certifier certified records a PASS delta", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "tests/fixtures/loop/certifiable"));
    const none = new NoneHarnessClient();
    const working: HarnessClient = {
      run: async (unitId, worktree, promptPath, digest) => {
        writeFileSync(join(worktree, "built.txt"), "ok\n");
        return none.run(unitId, worktree, promptPath, digest);
      },
      resume: (id, p) => none.resume(id, p),
      stop: (id) => none.stop(id),
      events: (id) => none.events(id),
    };
    try {
      const summary = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: working });
      for (const r of summary.dispatched) assert.equal(r.kind, "verifying");
      assert.ok(learnEvents(repo.root).every((e) => e.payload.terminal_outcome === "PASS"));
    } finally {
      repo.cleanup();
    }
  });

  it("a unit an agent built but the certifier did not certify records its not_certified halt, naming the verdict (KT-206)", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "tests/fixtures/loop/certifiable"));
    // Require a check the project never configures, so the verdict is NOT_CERTIFIED (on_not_run: not_certified).
    const config = join(repo.root, "agentic.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replace("required_gates: [command.test_unit]", "required_gates: [command.test_unit, command.lint]"));
    spawnSync("git", ["commit", "-qam", "require lint"], { cwd: repo.root });
    const none = new NoneHarnessClient();
    const working: HarnessClient = {
      run: async (unitId, worktree, promptPath, digest) => {
        writeFileSync(join(worktree, "built.txt"), "ok\n");
        return none.run(unitId, worktree, promptPath, digest);
      },
      resume: (id, p) => none.resume(id, p),
      stop: (id) => none.stop(id),
      events: (id) => none.events(id),
    };
    try {
      await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT, harness: working });
      assert.ok(learnEvents(repo.root).every((e) => e.payload.terminal_outcome === "HALT"));
      const memory = readFileSync(join(repo.root, "AGENTS.memory.md"), "utf8");
      assert.match(memory, /Outcome: HALT\(not_certified\)/);
      assert.match(memory, /certification came back NOT_CERTIFIED/);
    } finally {
      repo.cleanup();
    }
  });

  it("a failed learn step is a learn.failed event and a reported failure, and the pass still completes", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/seeded-failures/template-error"));
    try {
      mkdirSync(join(repo.root, "AGENTS.memory.md"), { recursive: true });
      const summary = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
      assert.equal(summary.dispatched[0]!.kind, "halted");
      assert.deepEqual(summary.learnFailures.map((f) => f.failure_mode), ["learn.write_failed"]);
      const events = learnEvents(repo.root);
      assert.deepEqual(events.map((e) => [e.type, e.payload.failure_mode]), [["learn.failed", "learn.write_failed"]]);
    } finally {
      repo.cleanup();
    }
  });
});
