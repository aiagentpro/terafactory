// the standard work every agent follows — one text, harness-neutral,
// never asking the agent to record, publish or wait for a person, used by
// `terafactory init`, the empty-body prompt and the reference project.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { STANDARD_WORK } from "../../cli/src/loop/standard-work.ts";
import { QUESTION_CATEGORIES } from "../../cli/src/loop/question-category.ts";
import { effectivePromptTemplate, isStandardWorkCopy, loadWorkflow, renderPrompt, type Issue } from "../../cli/src/loop/workflow.ts";
import { runInit } from "../../cli/src/cli/init.ts";
import { standardWorkChecks } from "../../cli/src/cli/doctor.ts";
import { SchemaValidator } from "../../cli/src/schema/validator.ts";
import { parse as parseYaml } from "yaml";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const HARNESS_NAMES = /\b(codex|claude|cline|opencode|kimi|deepseek|cursor|gemini|copilot|devin)\b/i;
const PUBLISH_WORDS = /\b(commit|push|pull requests?|open a PR|merge)\b/i;
const PROHIBITION = /\b(never|do not|don't|not)\b/i;
const APPROVAL = /\b(approv\w*|wait for|ask (a|the) (human|person|operator|user)|confirm with)\b/i;

const ISSUE: Issue = {
  id: "1", native_ref: null, identifier: "DEMO-9", title: "Add due dates", description: null, priority: null, state: "Ready",
  branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], created_at: null, updated_at: null,
} as unknown as Issue;

/** Sentences naming a publish step must forbid it; the loop owns recording and publishing (ADR-062). */
function publishInstructions(text: string): string[] {
  return text.split(/(?<=[.:;])\s+|\n\s*[-\d]+[.)]?\s+/).filter((s) => PUBLISH_WORDS.test(s) && !PROHIBITION.test(s));
}

function agentsBlock(): string {
  const cwd = mkdtempSync(join(tmpdir(), "tera-std-"));
  try {
    runInit({ cwd, projectName: "demo" });
    const agents = readFileSync(join(cwd, "AGENTS.md"), "utf8");
    return agents.slice(agents.indexOf("<!-- terafactory:start -->"), agents.indexOf("<!-- terafactory:end -->"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("standard work (KT-161)", () => {
  const texts: [string, string][] = [["standard work", STANDARD_WORK], ["AGENTS.md block", agentsBlock()]];

  for (const [name, text] of texts) {
    it(`${name} names no agent or vendor`, () => assert.doesNotMatch(text, HARNESS_NAMES));
    it(`${name} never asks the agent to wait for approval`, () => assert.doesNotMatch(text, APPROVAL));
    it(`${name} never asks the agent to record or publish its work`, () => assert.deepEqual(publishInstructions(text), []));
  }

  it("the lint catches an instruction to publish and allows a prohibition", () => {
    assert.equal(publishInstructions("When done, commit your work.").length, 1);
    assert.equal(publishInstructions("Never push or open pull requests yourself.").length, 0);
  });

  it("tells the agent to name each test after its criterion and to run the configured commands", () => {
    assert.match(STANDARD_WORK, /`holdout\.acceptance`\s+and `holdout\.rule` are checked by an independent inspection/);
    assert.doesNotMatch(STANDARD_WORK, /check_ref/, "a planned criterion names its proof method, never a test (ADR-070)");
    assert.match(STANDARD_WORK, /Never delete, skip or weaken an existing test or assertion/);
    assert.match(STANDARD_WORK, /When the prompt lists the ticket's scope,\s+start from those files; change another file when the ticket needs it/);
    assert.match(STANDARD_WORK, /certifies the change, not when you think it works/);
    assert.match(STANDARD_WORK, /`commands:` in\s+`agentic\.config\.yaml`/);
    assert.match(STANDARD_WORK, /unit-plan\.yaml/);
  });

  it("renders strictly with only the variables SPEC.md §5.4 provides", () => {
    const first = renderPrompt(STANDARD_WORK, { issue: ISSUE, attempt: null });
    assert.match(first, /^You are working on DEMO-9: Add due dates \(attempt 1\)\./);
    assert.match(renderPrompt(STANDARD_WORK, { issue: ISSUE, attempt: 2 }), /\(attempt 2\)/);
    assert.doesNotMatch(first, /\{\{/);
  });

  it("its example unit plan is valid against the unit-plan schema, criteria naming a real gate (KT-158)", async () => {
    const rendered = renderPrompt(STANDARD_WORK, { issue: ISSUE, attempt: null });
    const blocks = [...rendered.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!);
    const plan = parseYaml(blocks.find((b) => b.includes("children:"))!) as { children: { acceptance_criteria: { check: string }[] }[] };
    const result = await new SchemaValidator(REPO_ROOT).validate("contracts/unit-plan.schema.yaml", plan);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual([...new Set(plan.children.flatMap((c) => c.acceptance_criteria.map((a) => a.check)))], ["holdout.acceptance", "holdout.rule"]);
  });

  it("its example stop is valid against cannot-build's schema, naming every category (ADR-072 D4, KT-477)", async () => {
    const rendered = renderPrompt(STANDARD_WORK, { issue: ISSUE, attempt: null });
    const stop = [...rendered.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).find((b) => b.includes("reason:"))!;
    assert.deepEqual(Object.keys(parseYaml(stop) as object), ["schema_version", "category", "reason", "questions", "looked_at", "conflicts_with"]);
    const result = await new SchemaValidator(REPO_ROOT).validate("contracts/cannot-build.schema.yaml", parseYaml(stop));
    assert.ok(result.ok, JSON.stringify(result));
    for (const c of QUESTION_CATEGORIES) assert.match(rendered, new RegExp(`\`${c}\``), c);
    assert.match(rendered, /Decide everything you can decide yourself/);
    assert.match(rendered, /First look at the ticket, its links, the\s+repository, its docs and earlier tickets/);
    assert.match(rendered, /every question in one stop/);
  });

  it("the examples' WORKFLOW.md bodies give the current standard work by reference, never a copy (KT-270)", () => {
    for (const example of ["demo-spec", "ai-system"].filter((e) => existsSync(join(REPO_ROOT, "examples", e)))) {
      const def = loadWorkflow(join(REPO_ROOT, "examples", example, "WORKFLOW.md"));
      assert.ok(effectivePromptTemplate(def).startsWith(STANDARD_WORK.trim()), example);
      assert.equal(isStandardWorkCopy(def.promptTemplate), false, `${example} carries a copy`);
    }
  });

  it("init never overwrites a project's own WORKFLOW.md", () => {
    const cwd = mkdtempSync(join(tmpdir(), "tera-std-own-"));
    try {
      writeFileSync(join(cwd, "WORKFLOW.md"), "---\ntracker:\n  path: board.md\n---\nOur own instructions.\n");
      const result = runInit({ cwd, projectName: "demo" });
      assert.ok(result.skipped.includes("WORKFLOW.md (preserved)"));
      assert.equal(readFileSync(join(cwd, "WORKFLOW.md"), "utf8"), "---\ntracker:\n  path: board.md\n---\nOur own instructions.\n");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("every repository runs the current standard work (KT-270)", () => {
  const body = (template: string) => ({ config: {}, promptTemplate: template }) as Parameters<typeof effectivePromptTemplate>[0];

  it("gives the current standard work for {{ standard_work }}, with the repository's own text around it, and for an empty body", () => {
    assert.equal(effectivePromptTemplate(body("")), STANDARD_WORK);
    assert.equal(effectivePromptTemplate(body("{{ standard_work }}\n\n## About this repository\n\nA library.")), `${STANDARD_WORK.trim()}\n\n## About this repository\n\nA library.`);
    assert.equal(effectivePromptTemplate(body("Work on {{ issue.identifier }}.")), "Work on {{ issue.identifier }}.", "a body of the team's own is the prompt, as SPEC.md says");
  });

  it("doctor warns about a body that is an older copy, and says what a body without the reference does", () => {
    const dir = mkdtempSync(join(tmpdir(), "tera-sw-"));
    try {
      const write = (b: string) => writeFileSync(join(dir, "WORKFLOW.md"), `---\ntracker: { path: kanban.md }\n---\n${b}`);
      // The testbed's body until 2026-10-02: written by an init before .
      write("You are working on {{ issue.identifier }}: {{ issue.title }} (attempt {{ attempt | default: 1 }}).\n\nFollow this standard work. The factory checks the result itself.\n");
      assert.match(standardWorkChecks(dir)[0]!.detail!, /^warning: WORKFLOW\.md's body is an older copy of the standard work, so it misses what later versions added\. Put \{\{ standard_work \}\} in the body/);
      write("{{ standard_work }}\n");
      assert.equal(standardWorkChecks(dir)[0]!.detail, "every agent gets terafactory's current standard work");
      write("Do it our way.\n");
      assert.match(standardWorkChecks(dir)[0]!.detail!, /replaces terafactory's standard work; add \{\{ standard_work \}\}/);
      assert.ok(standardWorkChecks(dir).every((c) => c.ok), "a warning, never a failure");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
