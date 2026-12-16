// W4-PLAN-001, FR-PLAN-01. The coding agent plans inside its own
// session from the ticket, any linked spec, AGENTS.md and WORKFLOW.md.
// Proved at the dispatch surface: the assembled prompt is what the harness
// client actually receives through runUnitUntilMerged (git=none).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { assemblePrompt, attemptPromptPath, linkedSpecPath, writeAttemptPrompt, type PromptInput } from "../../cli/src/loop/prompt.ts";
import { runUnitUntilMerged } from "../../cli/src/loop/run-until-merged.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { TemplateRenderError, type Issue, type WorkflowDefinition } from "../../cli/src/loop/workflow.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import type { HarnessClientResult } from "../../cli/src/types/generated/harness-result.ts";

const REAL_TERAFACTORY_ROOT = resolve(import.meta.dirname, "../..");
const WRITER = { kind: "system" as const, component: "scheduler" };

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "1",
    native_ref: null,
    identifier: "DEMO-7",
    title: "Add a health endpoint",
    description: "Expose GET /health returning 200 with the build version.",
    priority: null,
    state: "Ready",
    branch_name: null,
    url: null,
    assignee_id: null,
    labels: [],
    blocked_by: [],
    dispatchable: true,
    created_at: null,
    updated_at: null,
    ...overrides,
  };
}

const WORKFLOW: WorkflowDefinition = {
  config: {},
  promptTemplate: "Work on {{ issue.identifier }} (attempt {{ attempt }}). Plan first, then implement and run the tests.",
};

async function withWorktree(body: (worktree: string) => Promise<void> | void): Promise<void> {
  const worktree = mkdtempSync(join(tmpdir(), "tera-prompt-"));
  try {
    writeFileSync(join(worktree, "AGENTS.md"), "# Agents\n\nRun `npm test` before committing.\n");
    await body(worktree);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
}

function input(worktree: string, overrides: Partial<PromptInput> = {}): PromptInput {
  return { issue: issue(), workflow: WORKFLOW, worktree, attempt: 1, ...overrides };
}

describe("assemblePrompt — the agent's planning context (FR-PLAN-01)", () => {
  it("adds the sections a registered extension supplies, after the ticket's own, and none otherwise", async () => {
    await withWorktree((worktree) => {
      const prompt = assemblePrompt(input(worktree, { extensionSections: ["## From an extension\n\nRead this first."] }));
      assert.match(prompt, /## From an extension\n\nRead this first\./);
      assert.doesNotMatch(assemblePrompt(input(worktree)), /From an extension/);
    });
  });

  it("a ticket with no linked spec plans from the ticket body and repository context alone", async () => {
    await withWorktree((worktree) => {
      const prompt = assemblePrompt(input(worktree));
      assert.match(prompt, /^Work on DEMO-7 \(attempt 1\)\. Plan first/);
      assert.match(prompt, /## Ticket DEMO-7: Add a health endpoint\n\nExpose GET \/health/);
      assert.match(prompt, /## Repository guidance \(AGENTS\.md\)\n\n# Agents/);
      assert.doesNotMatch(prompt, /Linked spec/);
      assert.equal(linkedSpecPath(issue()), null);
    });
  });

  it("lists the files a ticket is planned to change as its scope, and no scope when it names none (ADR-072 D2)", async () => {
    await withWorktree((worktree) => {
      const scoped = assemblePrompt(input(worktree, { issue: issue({ description: "Expose GET /health.\nFiles: src/health.ts, test/health.test.ts" }) }));
      assert.match(scoped, /## Scope\n\nThe files this ticket is planned to change, where to start; change another file when the ticket needs it, and say which and why in your final message:\n\n- `src\/health\.ts`\n- `test\/health\.test\.ts`/);
      assert.doesNotMatch(assemblePrompt(input(worktree)), /## Scope/);
    });
  });

  it("ends with the exact name of every test the criteria need, and nothing for holdout or bare-gate criteria (KT-292)", async () => {
    await withWorktree((worktree) => {
      const description = [
        "Implement FR-5.",
        "DEMO-3-AC1: given two edits to different fields, when they are merged, then both edits survive (check: command.test_unit::merges fields independently).",
        "DEMO-3-AC2: given eleven conflicts, when they are logged, then the conflict_log keeps the latest 10 (check: command.test_unit::conflict log (FR-6) > keeps 10).",
        "DEMO-3-AC3: given a merge, when it runs, then it is proven by the inspector (check: holdout.acceptance).",
        "DEMO-3-AC4: given the build, when it runs, then it type-checks (check: command.type_check).",
      ].join("\n");
      const prompt = assemblePrompt(input(worktree, { issue: issue({ description }) }));
      assert.match(prompt, /## Name these tests exactly\n\nEach criterion below is proven only by a test with exactly this name, run by the check shown\. A test named any other way does not count\.\n\n- `merges fields independently` \(command\.test_unit, proves DEMO-3-AC1\)\n- `conflict log \(FR-6\) > keeps 10` \(command\.test_unit, proves DEMO-3-AC2\)\n$/);
      assert.doesNotMatch(assemblePrompt(input(worktree)), /## Name these tests exactly/);
    });
  });

  it("includes the spec a ticket links with a `Spec:` line", async () => {
    await withWorktree((worktree) => {
      mkdirSync(join(worktree, "specs"));
      writeFileSync(join(worktree, "specs", "health.md"), "# Health\n\nMust not require auth.\n");
      const prompt = assemblePrompt(input(worktree, { issue: issue({ description: "Add the endpoint.\n\nSpec: specs/health.md\n" }) }));
      assert.match(prompt, /## Linked spec \(specs\/health\.md\)\n\n# Health\n\nMust not require auth\./);
    });
  });

  it("never reads, and never stops on, a linked spec that is missing, absolute, a link, or escapes the worktree (directly or by symlink)", async () => {
    await withWorktree((worktree) => {
      const outside = mkdtempSync(join(tmpdir(), "tera-prompt-outside-"));
      try {
        writeFileSync(join(outside, "secret.md"), "outside\n");
        symlinkSync(join(outside, "secret.md"), join(worktree, "link.md"));
        // Never read and never a stop (ADR-095): the ticket goes on, and the prompt says the spec is not in the repository.
        for (const spec of ["specs/missing.md", join(outside, "secret.md"), "../outside.md", "link.md", "https://confluence.example.test/page/1"]) {
          const prompt = assemblePrompt(input(worktree, { issue: issue({ description: `Spec: ${spec}` }) }));
          assert.match(prompt, /not a file of this repository/, spec);
          assert.doesNotMatch(prompt, /\n\noutside\n/, "a path outside the worktree is never read");
        }
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it("never shows the next agent a stop the machine caused as a lesson, though it stays on record (ADR-082 D3, KT-727)", async () => {
    await withWorktree((worktree) => {
      writeFileSync(join(worktree, "AGENTS.memory.md"), [
        "# AGENTS.memory.md", "", "## Run outcomes", "",
        "### unit — 2026-10-29 — trace-machine", "Outcome: HALT(not_certified)", "Cause: the machine where it ran, not the change", "", "P-2: pytest: not found", "",
        "### unit — 2026-10-29 — trace-stalled", "Outcome: HALT(stalled)", "", "P-4: left building by a pass that ended", "",
        "### unit — 2026-10-28 — trace-real", "Outcome: HALT(not_certified)", "", "P-6: criterion_check_fail", "",
      ].join("\n"));
      const prompt = assemblePrompt(input(worktree, { lessonCount: 5 }));
      assert.match(prompt, /trace-real/, "a stop the change caused is still taught");
      assert.doesNotMatch(prompt, /trace-machine|trace-stalled/);
    });
  });

  it("adds the newest lessons from AGENTS.memory.md, capped at the lesson count", async () => {
    await withWorktree((worktree) => {
      writeFileSync(
        join(worktree, "AGENTS.memory.md"),
        [
          "# AGENTS.memory.md",
          "",
          "## Run outcomes",
          "",
          "### unit — 2026-09-01 — trace-aaaaaa",
          "Outcome: FAIL(attempts_exhausted)",
          "",
          "### unit — 2026-09-20 — trace-bbbbbb",
          "Outcome: PASS",
          "",
          "## Anti-patterns",
          "",
          "### unit — 2026-09-10 — trace-cccccc",
          "Do not mock the tracker in integration tests.",
          "",
        ].join("\n"),
      );
      const prompt = assemblePrompt(input(worktree, { lessonCount: 2 }));
      assert.match(prompt, /## Recent lessons \(AGENTS\.memory\.md\)/);
      assert.ok(prompt.indexOf("2026-09-20") < prompt.indexOf("2026-09-10"), "newest first");
      assert.doesNotMatch(prompt, /2026-09-01/, "capped at lessonCount");
    });
  });

  it("redacts secret-shaped and known secret values before the prompt leaves the module", async () => {
    await withWorktree((worktree) => {
      const token = `ghp_${"A".repeat(36)}`;
      const prompt = assemblePrompt(input(worktree, { issue: issue({ description: `The deploy uses ${token}.` }) }));
      assert.doesNotMatch(prompt, new RegExp(token));
      assert.match(prompt, /\[REDACTED\]/);
    });
  });

  it("renders WORKFLOW.md strictly: an unknown variable throws instead of producing a blank prompt", async () => {
    await withWorktree((worktree) => {
      assert.throws(() => assemblePrompt(input(worktree, { workflow: { config: {}, promptTemplate: "{{ issue.nope }}" } })), TemplateRenderError);
    });
  });

  it("states plainly when a ticket has no description", async () => {
    await withWorktree((worktree) => {
      assert.match(assemblePrompt(input(worktree, { issue: issue({ description: null }) })), /The ticket has no description; plan from the title and the repository\./);
    });
  });
});

describe("the prompt gives terafactory's own narrative file", () => {
  it("gives the file in place of a narrative an earlier version wrote into AGENTS.md, and what merged since it", async () => {
    await withWorktree(async (worktree) => {
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: worktree, encoding: "utf8" }).stdout.trim();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const base = git("rev-parse", "--short=12", "HEAD");
      const block = (who: string, text: string) => `<!-- terafactory:narrative:start -->\n## About this codebase (written 2026-10-01, base ${base}, by ${who})\n\n### What it is\n\n${text}\n<!-- terafactory:narrative:end -->\n`;
      writeFileSync(join(worktree, "AGENTS.md"), `# Agents\n\n${block("old", "FROM THE OLD AGENTS FILE")}`);
      writeFileSync(join(worktree, ".terafactory-narrative.md"), block("priya", "FROM THE NARRATIVE FILE"));
      git("add", "-A");
      git("commit", "-q", "-m", "narrative");
      const prompt = assemblePrompt({ ...input(worktree), attempt: 1 });
      assert.match(prompt, /FROM THE NARRATIVE FILE/);
      assert.doesNotMatch(prompt, /FROM THE OLD AGENTS FILE/, "the file wins; the old one is not given twice");
      assert.match(prompt, /## Merged since the narrative was written \(2026-10-01, base [0-9a-f]{12}\)/);
      rmSync(join(worktree, ".terafactory-narrative.md"));
      assert.match(assemblePrompt({ ...input(worktree), attempt: 1 }), /FROM THE OLD AGENTS FILE/, "with no file, an earlier narrative in AGENTS.md is still read");
    });
  });
});

describe("the prompt says what merged since the narrative was written (KT-406)", () => {
  it("lists the commits since the narrative's base after AGENTS.md, and nothing when the narrative is current", async () => {
    await withWorktree(async (worktree) => {
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: worktree, encoding: "utf8" }).stdout.trim();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const base = git("rev-parse", "--short=12", "HEAD");
      writeFileSync(join(worktree, "AGENTS.md"), `# Agents\n\n<!-- terafactory:narrative:start -->\n## About this codebase (written 2026-10-01, base ${base}, by priya)\n\n### What it is\n\nA demo.\n<!-- terafactory:narrative:end -->\n`);
      git("add", "-A");
      git("commit", "-q", "-m", "narrative");
      git("commit", "-q", "--allow-empty", "-m", "Add refunds (DEMO-3)");
      const prompt = assemblePrompt({ ...input(worktree), attempt: 1 });
      assert.match(prompt, /## Repository guidance \(AGENTS\.md\)[\s\S]*## Merged since the narrative was written \(2026-10-01, base [0-9a-f]{12}\)\n\n- [0-9a-f]{7} \d{4}-\d{2}-\d{2} Add refunds \(DEMO-3\)\n- [0-9a-f]{7} \d{4}-\d{2}-\d{2} narrative/);
      const current = git("rev-parse", "--short=12", "HEAD");
      writeFileSync(join(worktree, "AGENTS.md"), readFileSync(join(worktree, "AGENTS.md"), "utf8").replace(base, current));
      assert.doesNotMatch(assemblePrompt({ ...input(worktree), attempt: 1 }), /Merged since the narrative/, "a narrative of the present base adds nothing");
    });
  });
});

describe("dispatch surface — the harness receives the assembled planning context", () => {
  it("writes attempts/<unit>/<n>/prompt.md and runUnitUntilMerged hands exactly that to the agent", async () => {
    await withWorktree(async (worktree) => {
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: worktree });
      // A unit worktree always starts from its base; the pre-publish secret scan diffs against it.
      spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", "commit", "-q", "--allow-empty", "-m", "base"], { cwd: worktree });
      spawnSync("git", ["checkout", "-q", "-b", "tera/DEMO-7"], { cwd: worktree });
      const runDir = mkdtempSync(join(tmpdir(), "tera-prompt-run-"));
      try {
        const registry = RunRegistry.create(runDir, "tracker:kanban:DEMO-7", WRITER);
        const promptPath = writeAttemptPrompt(runDir, "DEMO-7", { ...input(worktree), attempt: 1 });
        assert.equal(promptPath, attemptPromptPath(runDir, "DEMO-7", 1));

        const seen: string[] = [];
        const result: HarnessClientResult = { exit_code: 0, terminal_state: "completed", session_id: "s", cost: { tokens_in: 1, tokens_out: 1, usd: 0 }, duration_ms: 1, files_written: [] };
        const harness: HarnessClient = {
          run: async (_u, w, p) => {
            seen.push(readFileSync(p, "utf8"));
            writeFileSync(join(w, "model.ts"), "export {};\n");
            return result;
          },
          resume: async () => result,
          stop: async () => {},
          events: async function* () {},
        };

        const outcome = await runUnitUntilMerged({
          unitId: "DEMO-7",
          worktree,
          promptPath,
          branch: "tera/DEMO-7",
          base: "main",
          prTitle: "DEMO-7",
          prBody: "",
          harness,
          policyDigest: `sha256:${"0".repeat(64)}`,
          gitImpl: "none",
          repoRoot: worktree,
          consumerRoot: worktree,
          maxAttempts: 1,
          autoMerge: false,
          registry,
          writer: WRITER,
          terafactoryRoot: REAL_TERAFACTORY_ROOT,
        });

        assert.equal(outcome.kind, "merged");
        assert.equal(seen.length, 1);
        assert.equal(seen[0], readFileSync(promptPath, "utf8"));
        assert.match(seen[0]!, /## Ticket DEMO-7/);
        assert.match(seen[0]!, /Run `npm test` before committing\./);
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    });
  });
});
