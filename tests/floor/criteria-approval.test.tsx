// a ticket sent to the factory without acceptance criteria gets a
// draft from the project's agent, read-only on a throwaway worktree, in the
// background; it is taken as drafted when the draft carries every criterion
// the ticket states, else a person finishes it. The approval is an event
// naming who and how; the loop builds and certifies against the approved
// criteria even when the ticket's own text states none.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { takeIntoFactory } from "../../cli/src/services/backlog.ts";
import { ControlError } from "../../cli/src/services/control.ts";
import { loadStationSkill, type StationSkill } from "../../cli/src/stations/skill.ts";
import { statedCriteria } from "../../cli/src/loop/ticket-criteria.ts";
import { criteriaFromAnswer, draftCriteria, misnamedProof, renderCriteriaPrompt, uncoveredCriteria, setAsideLines, unprovableCriteria, type CriteriaDraft, type DraftTicket } from "../../cli/src/services/criteria-draft.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { spec } from "../../cli/src/floor/unit-detail.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { CriteriaReview } from "../../floor-client/src/components/CriteriaReview.tsx";
import { AvailableCard } from "../../floor-client/src/components/Board.tsx";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const ANSWER = [
  "I read src/queue.ts and the tests in test/.",
  "AC-1: given three enqueued operations, when the queue is listed, then they come back in client_timestamp order (check: holdout.acceptance).",
  "AC-2: given an acknowledgement, when it is applied, then those operations leave the queue (check: holdout.acceptance).",
  "Nothing else to add.",
].join("\n");
const KANBAN = "## Backlog\n- [DEMO-2] Keep a local write queue\n  Implement FR-1 in src/queue.ts.\n- [DEMO-4] Stated\n  DEMO-4-AC1: given a, when b, then c (check: command.test_unit::t).\n\n## Ready\n\n## Done\n";
const TRACKER = { kind: "kanban", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready" };
const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-criteria-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "CI");
  git(root, "config", "user.email", "ci@test");
  writeFileSync(join(root, "README.md"), "# App\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  writeFileSync(join(root, "kanban.md"), KANBAN);
  return root;
}

/** An agent that answers with `answer` (the next of several on each ask), recording where it ran and what it was asked. */
function scripted(answer: string | readonly string[], exit = 0): HarnessClient & { seen: { worktree: string; prompt: string }[] } {
  const none = new NoneHarnessClient();
  const seen: { worktree: string; prompt: string }[] = [];
  const answers = typeof answer === "string" ? [answer] : answer;
  return {
    seen,
    run: async (_u, w, p) => {
      seen.push({ worktree: w, prompt: readFileSync(p, "utf8") });
      const final_message = answers[Math.min(seen.length, answers.length) - 1];
      return { unit_id: "draft", exit_code: exit, terminal_state: exit === 0 ? "end_turn" : "error", final_message, files_written: [], cost: { tokens_in: 0, tokens_out: 0, usd: 0, duration_ms: 1 } } as never;
    },
    resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}
const SKILL = join(REPO_ROOT, "factory", "skills", "criteria-drafting");
/** A skill whose body is `body`, for rendering checks. */
const skillOf = (body: string): StationSkill => ({ name: "t", description: "t", body, references: [], digest: "sha256:t" });

describe("drafting criteria (KT-191)", () => {
  it("runs the agent on a throwaway worktree with the ticket and the checks, keeps the criteria its answer states, and removes the worktree", async () => {
    const root = repo();
    try {
      const agent = scripted(ANSWER);
      const d = await draftCriteria(root, { key: "DEMO-2", title: "Keep a local write queue", description: "Implement FR-1 in src/queue.ts." }, { harness: agent, agent: "claude-code", base: "main", checks: ["command.install", "command.test_unit"], reported: ["command.test_unit"], inspected: true, skill: SKILL });
      assert.deepEqual(d, { ok: true, drafted_by: "claude-code", set_aside: [], criteria: [
        { given: "three enqueued operations", when: "the queue is listed", then: "they come back in client_timestamp order", check: "holdout.acceptance" },
        { given: "an acknowledgement", when: "it is applied", then: "those operations leave the queue", check: "holdout.acceptance" },
      ] });
      const { worktree, prompt } = agent.seen[0]!;
      assert.match(prompt, /drafting the acceptance criteria for DEMO-2: Keep a local write queue[\s\S]*Implement FR-1 in src\/queue\.ts\.[\s\S]*- command\.install\n- command\.test_unit[\s\S]*Do not change any file/);
      assert.equal(existsSync(worktree), false, "the worktree is removed");
      assert.ok(!git(root, "worktree", "list").stdout.includes(worktree), "and unregistered");
      const drafts = join(runtimeDir(root), "drafts");
      assert.ok(readdirSync(drafts).some((d) => existsSync(join(drafts, d, "prompt.md"))), "the prompt stays for the record");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says why when the agent fails or answers in another form, so the person writes them by hand", async () => {
    const root = repo();
    try {
      const deps = { agent: "codex", base: "main", checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true, skill: SKILL };
      const failed = await draftCriteria(root, { key: "DEMO-2", title: "t", description: null }, { ...deps, harness: scripted("rate limited", 1) });
      assert.deepEqual(failed, { ok: false, detail: "codex could not draft criteria: rate limited" });
      const prose = await draftCriteria(root, { key: "DEMO-2", title: "t", description: null }, { ...deps, harness: scripted("It should work well.") });
      assert.deepEqual(prose, { ok: false, detail: "codex answered without a criterion in the expected form; write them by hand" });
      const silent = await draftCriteria(root, { key: "DEMO-2", title: "t", description: null }, { ...deps, harness: scripted("") });
      assert.deepEqual(silent, { ok: false, detail: "codex ended its session without an answer; its transcript is kept under .terafactory/runtime/drafts" }, "an empty answer is not called a format problem");
      assert.deepEqual(criteriaFromAnswer("AC-1: given a, when b, then c (check: command.lint)."), [{ given: "a", when: "b", then: "c", check: "command.lint" }], "a criterion may name its check alone");
      assert.match(renderCriteriaPrompt(skillOf("{{ key }} {{ nope }}"), { key: "K-1", title: "t", description: null }, [], true), /^<!-- standard work: skill t sha256:t -->\n\nK-1 \{\{ nope \}\}\n$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("an answer wrapped in markdown is read as its lines", () => {
  // OpenCode answered AW-style criteria in bold, each check clause in code ticks on its own line.
  const MARKDOWN = "Here is the draft.\n\n**AC-1:** given `Settings` loads, when a retired key is set, then it is ignored.  \n(check: `command.test_unit::Settings > ignores retired keys`)  \nAC-1 covers: 1, 2\n";

  it("reads the criterion with emphasis removed and its check clause rejoined, and counts what it covers", () => {
    assert.deepEqual(criteriaFromAnswer(MARKDOWN), [{ given: "Settings loads", when: "a retired key is set", then: "it is ignored.", check: "command.test_unit", test: "Settings > ignores retired keys" }]);
    assert.deepEqual(uncoveredCriteria(MARKDOWN, 2), []);
  });

  it("still takes no line in another form as a criterion", () => {
    assert.deepEqual(criteriaFromAnswer("**AC-1:** it should work well.\n(check: `command.test_unit`)"), []);
  });
});

describe("the ticket's own criteria are always carried (KT-191)", () => {
  const MARKDOWN = "Remove the pipeline.\n\n## Acceptance criteria\n- The crawl job is gone\n2) Extraction no longer calls the LLM\n\n## Notes\nKeep the schema.";
  // Jira's text drops list marks and leaves a blank line between items.
  const JIRA = "Remove the pipeline.\n\nAcceptance Criteria\n\nThe crawl job is gone\n\nExtraction no longer calls the LLM\n\nOut of scope:\n\nThe schema";
  const COVERING = "AC-1: given the app, when it starts, then no crawl job is scheduled (check: holdout.rule).\nAC-2: given a page, when it is ingested, then no model is called (check: holdout.acceptance).\nAC-1 covers: 1\nAC-2 covers: 2";
  const DROPPING = "AC-1: given the app, when it starts, then no crawl job is scheduled (check: holdout.rule).\nAC-1 covers: 1";

  it("reads them from a markdown section or from Jira's flattened text, up to the next section", () => {
    assert.deepEqual(statedCriteria(MARKDOWN), ["The crawl job is gone", "Extraction no longer calls the LLM"]);
    assert.deepEqual(statedCriteria(JIRA), ["The crawl job is gone", "Extraction no longer calls the LLM"]);
    assert.deepEqual(statedCriteria("**Acceptance criteria:**\n1. It works"), ["It works"]);
    assert.deepEqual(statedCriteria("Just do it."), []);
    assert.deepEqual(statedCriteria(null), []);
  });

  it("numbers them in the prompt and counts only those a drafted criterion says it covers", () => {
    assert.match(renderCriteriaPrompt(skillOf("{{ stated }}"), { key: "K-1", title: "t", description: MARKDOWN }, [], true), /\n\n1\. The crawl job is gone\n2\. Extraction no longer calls the LLM\n$/);
    assert.match(renderCriteriaPrompt(skillOf("{{ stated }}"), { key: "K-1", title: "t", description: null }, [], true), /states none/);
    assert.deepEqual(uncoveredCriteria(COVERING, 2), []);
    assert.deepEqual(uncoveredCriteria(DROPPING, 2), [2]);
    assert.deepEqual(uncoveredCriteria("AC-1: given a, when b, then c (check: x).\nAC-9 covers: 1, 2", 2), [1, 2], "a covers line for a criterion not drafted counts for nothing");
  });

  it("asks again naming what the draft dropped, and takes the second draft when it carries them all", async () => {
    const root = repo();
    try {
      const agent = scripted([DROPPING, COVERING]);
      const d = await draftCriteria(root, { key: "AW-12", title: "Remove the pipeline", description: MARKDOWN }, { harness: agent, agent: "claude-code", base: "main", checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true, skill: SKILL });
      assert.equal(d.ok, true);
      assert.equal(d.ok && d.criteria.length, 2);
      assert.equal(agent.seen.length, 2);
      assert.match(agent.seen[1]!.prompt, /The draft left out this line the ticket states: 2\. Extraction no longer calls the LLM\. Carry each in a criterion, or, if it is not a criterion, answer "<number> not a criterion: <why>"\. Answer again/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("takes a draft that sets aside a line that is not a criterion, with the line and why, never halting on it (KT-259)", async () => {
    // AW-14 on the testbed: a "References" heading and its note read as two more of the ticket's criteria.
    const ticket = "### Acceptance criteria\n- The crawl job is gone\n- Extraction no longer calls the LLM\nReferences\ndocs/prd.md: PRD §4";
    const answer = `${COVERING}\n3 not a criterion: a section heading.\n4. not a criterion: a reference to read, not a result to prove`;
    assert.deepEqual(setAsideLines(answer, statedCriteria(ticket)), [
      { line: 3, text: "References", why: "a section heading" },
      { line: 4, text: "docs/prd.md: PRD §4", why: "a reference to read, not a result to prove" },
    ]);
    assert.deepEqual(setAsideLines("9 not a criterion: no such line", ["a"]), [], "only lines the ticket has");
    const root = repo();
    try {
      const agent = scripted([answer]);
      const d = await draftCriteria(root, { key: "AW-14", title: "Remove pages", description: ticket }, { harness: agent, agent: "codex", base: "main", checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true, skill: SKILL });
      assert.equal(agent.seen.length, 1, "nothing to ask again");
      assert.deepEqual(d.ok ? [d.criteria.length, d.set_aside.map((s) => s.text)] : d.detail, [2, ["References", "docs/prd.md: PRD §4"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a draft that still drops one, with the draft kept for a person to finish", async () => {
    const root = repo();
    try {
      const d = await draftCriteria(root, { key: "AW-12", title: "Remove the pipeline", description: MARKDOWN }, { harness: scripted(DROPPING), agent: "codex", base: "main", checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true, skill: SKILL });
      assert.equal(d.ok, false);
      assert.match(!d.ok ? d.detail : "", /left out this line the ticket states: 2\. Extraction no longer calls the LLM\. .* Correct them and approve\./);
      assert.deepEqual(!d.ok ? [d.criteria?.length, d.drafted_by] : [], [1, "codex"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("each criterion names how it is proven, never a test (ADR-070)", () => {
  const STATED = "Retire the keys.\n\n## Acceptance criteria\n- The legacy keys are gone";
  const NAMED = "AC-1: given the settings, when they load, then no legacy key is defined (check: command.test_unit::settings drops legacy keys).\nAC-1 covers: 1";
  const UNKNOWN = "AC-1: given the settings, when they load, then no legacy key is defined (check: command.e2e).\nAC-1 covers: 1";
  const RULE = "AC-1: given the settings, when they load, then no legacy key is defined (check: holdout.rule).\nAC-1 covers: 1";
  const deps = (answers: readonly string[]) => ({ harness: scripted(answers), agent: "codex", base: "main", checks: ["command.test_unit", "command.lint"], reported: ["command.test_unit"], inspected: true, skill: SKILL });

  it("names what is wrong with a test name or an unknown check, and takes the draft that names a method", () => {
    assert.deepEqual(misnamedProof(NAMED, { checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true }), ['AC-1 names the test "settings drops legacy keys"; name the method only']);
    assert.deepEqual(misnamedProof(UNKNOWN, { checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true }), ["AC-1 names command.e2e, which is neither a holdout method nor one of the project's checks"]);
    assert.deepEqual(misnamedProof(RULE, { checks: [], reported: [], inspected: true }), [], "the holdout methods are offered whatever the project's checks");
    assert.deepEqual(misnamedProof("AC-1: given a, when b, then c (check: command.lint).", { checks: ["command.lint"], reported: [], inspected: true }), [], "an existing check by its id is a method");
  });

  it("without an inspector, offers the builder's named tests and refuses a holdout method nobody would run (ADR-071)", () => {
    assert.deepEqual(misnamedProof(NAMED, { checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: false }), [], "the named test is the proof when no inspector writes one");
    assert.deepEqual(misnamedProof(RULE, { checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: false }), ["AC-1 names holdout.rule, but the project has no inspector to prove it; name a check and its test"]);
    assert.deepEqual(misnamedProof(UNKNOWN, { checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: false }), ["AC-1 names command.e2e, which is not one of the project's checks"]);
    assert.deepEqual(misnamedProof(NAMED, { checks: ["command.test_unit"], reported: [], inspected: false }), ['AC-1 names the test "settings drops legacy keys" in command.test_unit, which writes no test report, so the test could not be checked; name the check alone or declare its report'], "a test in a check that reports no tests cannot be judged (KT-238)");
    const template = loadStationSkill(SKILL);
    const builder = renderCriteriaPrompt(template, { key: "K-1", title: "t", description: null }, ["command.test_unit"], false);
    assert.match(builder, /`<check id>::<test name>`/);
    assert.match(builder, /\(check: command\.test_unit::<test name>\)\./);
    assert.doesNotMatch(builder, /holdout\./);
    const inspected = renderCriteriaPrompt(template, { key: "K-1", title: "t", description: null }, ["command.test_unit"], true);
    assert.match(inspected, /you never name a test/);
    assert.match(inspected, /\(check: holdout\.acceptance\)\./);
    assert.doesNotMatch(inspected, /\{\{/);
  });

  it("asks again naming the test it named, and refuses a draft that still names one, with it kept for a person", async () => {
    const root = repo();
    try {
      const d1 = deps([NAMED, RULE]);
      const fixed = await draftCriteria(root, { key: "AW-16", title: "Retire the keys", description: STATED }, d1);
      assert.deepEqual(fixed.ok && fixed.criteria, [{ given: "the settings", when: "they load", then: "no legacy key is defined", check: "holdout.rule" }]);
      assert.match(d1.harness.seen[1]!.prompt, /AC-1 names the test "settings drops legacy keys"; name the method only\. Answer again/);
      const still = await draftCriteria(root, { key: "AW-16", title: "Retire the keys", description: STATED }, deps([NAMED]));
      assert.equal(still.ok, false);
      assert.match(!still.ok ? still.detail : "", /names the test "settings drops legacy keys"; name the method only\. Correct them and approve\./);
      assert.equal(!still.ok && still.criteria?.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a ticket whose criterion cannot be proven at Planned, saying why, without asking again", async () => {
    const root = repo();
    try {
      const d = deps(["AC-1 unprovable: whether the copy reads well is a judgement, not a check."]);
      const draft = await draftCriteria(root, { key: "AW-16", title: "Retire the keys", description: STATED }, d);
      assert.deepEqual(draft.ok ? null : draft.detail, "codex found no way to prove AC-1: whether the copy reads well is a judgement, not a check. Make it provable or change the ticket, then approve.");
      assert.equal(d.harness.seen.length, 1, "an unprovable criterion is the ticket's problem: asking again would not fix it");
      assert.deepEqual(unprovableCriteria("**AC-2 unprovable:** needs a person"), [{ id: "AC-2", why: "needs a person" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ADR-097: one criterion nothing can prove no longer refuses the provable ones.
  it("carries the provable criteria and sets aside the line of one that cannot be proven, with why", async () => {
    const root = repo();
    try {
      const ticket = "### Acceptance criteria\n- The crawl job is gone\n- The copy reads well";
      const d = deps(["AC-1: given the app, when it starts, then no crawl job is scheduled (check: holdout.rule).\nAC-1 covers: 1\nAC-2 covers: 2\nAC-2 unprovable: whether the copy reads well is a judgement."]);
      const draft = await draftCriteria(root, { key: "AW-17", title: "Tidy", description: ticket }, d);
      assert.equal(draft.ok, true);
      assert.deepEqual(draft.ok && [draft.criteria.length, draft.set_aside, draft.unprovable], [1, [{ line: 2, text: "The copy reads well", why: "no way to prove it: whether the copy reads well is a judgement" }], [{ id: "AC-2", why: "whether the copy reads well is a judgement" }]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads a covers line as people write it: ranges, and, no colon", () => {
    const drafted = "AC-1: given a, when b, then c (check: x).\nAC-2: given a, when b, then c (check: x).";
    assert.deepEqual(uncoveredCriteria(`${drafted}\nAC-1 covers: 1-3\nAC-2 covers 4 and 6`, 6), [5]);
    assert.deepEqual(uncoveredCriteria(`${drafted}\nAC-1 covers: 1, 2; 3\nAC-2 covers: 4 to 6.`, 6), []);
    assert.deepEqual(uncoveredCriteria(`${drafted}\nAC-1 covers: 1–2`, 2), []);
  });
});

describe("a process step the ticket states is set aside, not unprovable (KT-271)", () => {
  const SKILL = resolve(REPO_ROOT, "factory/skills/criteria-drafting");
  // A stated line that holds a criterion and an approval, as AW-17 on the testbed did.
  const MIXED = "Drop the browser services.\n\nAcceptance criteria:\n- compose holds no browser service\n- CI workflow changes approved per the release rule; lint and tests pass\n";
  const DRAFTED = [
    "AC-1: given the compose files, when they are read, then no browser service is defined (check: holdout.rule).",
    "AC-2: given the change, when the project checks run, then lint and tests pass (check: command.test_unit).",
    "AC-1 covers: 1",
    "AC-2 covers: 2",
    "2 not a criterion: approving the CI changes is a process step, given by the person who merges the pull request.",
  ].join("\n");

  it("tells the drafter who approves a change here, and that an approval is a process step, never unprovable", () => {
    const skill = loadStationSkill(SKILL);
    const person = renderCriteriaPrompt(skill, { key: "K-1", title: "t", description: null }, ["command.test_unit"], true);
    assert.match(person, /How a change is approved in this project: a person reviews and merges each pull request/);
    assert.match(person, /process step[\s\S]*approval/);
    assert.match(person, /A process step is never this: it is\s+set aside in step 4\./);
    assert.doesNotMatch(person, /a manual step \("the\s+founder approves"\)[^\n]*unprovable/, "approval is no longer the example of unprovable");
    const factory = renderCriteriaPrompt(skill, { key: "K-1", title: "t", description: null }, ["command.test_unit"], true, "factory");
    assert.match(factory, /the factory merges certified work with no person in the loop/);
    assert.doesNotMatch(factory, /\{\{/);
  });

  it("takes a draft that carries a line's criterion and sets its approval aside, with why, without a person", async () => {
    const root = repo();
    try {
      const d = { harness: scripted([DRAFTED]), agent: "codex", base: "main", checks: ["command.test_unit"], reported: ["command.test_unit"], inspected: true, skill: SKILL, mergedBy: "person" as const };
      const draft = await draftCriteria(root, { key: "AW-17", title: "Drop the browser services", description: MIXED }, d);
      assert.equal(draft.ok, true, draft.ok ? "" : draft.detail);
      assert.equal(draft.ok && draft.criteria.length, 2);
      assert.deepEqual(draft.ok && draft.set_aside.map((x) => [x.line, x.why]), [[2, "approving the CI changes is a process step, given by the person who merges the pull request"]]);
      assert.match(d.harness.seen[0]!.prompt, /a person reviews and merges each pull request/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("approving criteria as a ticket is taken in (KT-191)", () => {
  it("writes them under the kanban card, records who approved what the agent drafted, and says so", async () => {
    const root = repo();
    try {
      await takeIntoFactory(root, OP, "DEMO-2", TRACKER, undefined, { criteria: [{ given: "three operations", when: "listed", then: "in order", check: "command.test_unit", test: "lists in order" }], draftedBy: "claude-code", approval: "person" });
      assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Ready\n- \[DEMO-2\] Keep a local write queue\n  Implement FR-1 in src\/queue\.ts\.\n  DEMO-2-AC1: given three operations, when listed, then in order \(check: command\.test_unit::lists in order\)\.\n/);
      const events = loadFactoryEvents(root);
      const approved = events.find((e) => e.type === "intake.criteria_approved")!;
      assert.deepEqual(approved.payload, { ticket: "DEMO-2", approved_by: "op", approval: "person", drafted_by: "claude-code", criteria: [{ ac_id: "DEMO-2-AC1", line: "DEMO-2-AC1: given three operations, when listed, then in order (check: command.test_unit::lists in order)." }] });
      assert.equal(approved.actor.kind, "operator");
      assert.match((events.find((e) => e.type === "operator_action")!.payload as { outcome: string }).outcome, /moved to Ready in kanban\.md; 1 acceptance criteria approved/);
      assert.equal(events.filter((e) => e.type === "unit.phase_timed").length, 0, "criteria a person approved were not timed as drafting");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("times the agent's drafting on the ticket's unit once it is taken in (KT-459)", async () => {
    const root = repo();
    try {
      await takeIntoFactory(root, OP, "DEMO-2", TRACKER, undefined, { criteria: [{ given: "three operations", when: "listed", then: "in order", check: "command.test_unit", test: "lists in order" }], draftedBy: "claude-code", approval: "automatic", draftedMs: 95_000.6 });
      const timed = loadFactoryEvents(root).filter((e) => e.type === "unit.phase_timed");
      assert.deepEqual(timed.map((e) => [e.unit_id, e.payload, e.actor.id]), [["DEMO-2", { phase: "criteria", duration_ms: 95_001 }, "criteria_drafting"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // ADR-097: a draft's text past the approval event's limits must not throw after the ticket moved.
  it("records a set-aside line past the event's limits cut to them, and refuses an overlong criterion before anything moves", async () => {
    const root = repo();
    try {
      const long = { line: 2, text: "x".repeat(2500), why: "y".repeat(800) };
      await takeIntoFactory(root, OP, "DEMO-2", TRACKER, undefined, { criteria: [{ given: "three operations", when: "listed", then: "in order", check: "command.test_unit", test: "lists in order" }], draftedBy: "claude-code", approval: "automatic", setAside: [long] });
      const approved = loadFactoryEvents(root).find((e) => e.type === "intake.criteria_approved")!.payload as { set_aside: { text: string; why: string }[] };
      assert.deepEqual([approved.set_aside[0]!.text.length, approved.set_aside[0]!.why.length], [2000, 500]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const other = repo();
    try {
      await assert.rejects(takeIntoFactory(other, OP, "DEMO-2", TRACKER, undefined, { criteria: [{ given: "a".repeat(2100), when: "b", then: "c", check: "command.test_unit", test: "t" }], draftedBy: null, approval: "person" }), (e: unknown) => e instanceof ControlError && /longer than 2000/.test(e.message));
      assert.equal(readFileSync(join(other, "kanban.md"), "utf8"), KANBAN, "the ticket was left where it was");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("refuses a criterion the loop could not read back, with the ticket left where it was", async () => {
    const root = repo();
    try {
      await assert.rejects(takeIntoFactory(root, OP, "DEMO-2", TRACKER, undefined, { criteria: [{ given: "a", when: "b", then: "c", check: "command.test_unit", test: "t" }].map((c) => ({ ...c, given: "a, when b" })), draftedBy: null, approval: "person" }), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.bad_criterion");
      assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), KANBAN);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shows them on a Jira ticket as a comment", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-criteria-jira-"));
    const FAKE_BIN = resolve(import.meta.dirname, "../adapters/fixtures/fake-bin");
    try {
      writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: jira\n  git_host: none\n");
      const log = join(root, "requests.log");
      const routes = join(root, "routes.json");
      writeFileSync(log, "");
      writeFileSync(routes, JSON.stringify([
        { match: "POST /search/jql", body: { issues: [{ key: "KT-20", fields: { summary: "Add search", description: null, status: { name: "Backlog" }, labels: [], priority: null, updated: null, issuelinks: [] } }] } },
        { match: "PUT /issue/KT-20/assignee", status: 204, body: "" },
        { match: "GET /issue/KT-20/transitions", body: { transitions: [{ id: "31", name: "In Progress", to: { name: "In Progress" } }] } },
        { match: "POST /issue/KT-20/transitions", status: 204, body: "" },
        { match: "POST /issue/KT-20/comment", status: 201, body: { id: "100" } },
      ]));
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${FAKE_BIN}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_CURL_ROUTES: routes, JIRA_BASE_URL: "https://jira.example.test", JIRA_USER_EMAIL: "bot@example.test", JIRA_API_TOKEN: "stub" };
      await takeIntoFactory(root, OP, "KT-20", { kind: "jira", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "In Progress", assignee: "acc-bot", projectKey: "KAN", env }, undefined, { criteria: [{ given: "a query", when: "searched", then: "matches show", check: "command.test_unit", test: "search matches" }], draftedBy: "claude-code", approval: "automatic" });
      const comment = readFileSync(log, "utf8").split("\n").find((l) => l.includes("/issue/KT-20/comment"))!;
      assert.match(comment, /Acceptance criteria drafted by claude-code, carrying every criterion this ticket states, and approved as drafted when op sent it to the terafactory floor[\s\S]*KT-20-AC1: given a query, when searched, then matches show \(check: command\.test_unit::search matches\)/);
      assert.match((loadFactoryEvents(root).find((e) => e.type === "operator_action")!.payload as { outcome: string }).outcome, /assigned in jira; 1 acceptance criteria approved as drafted, shown on the ticket/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the loop builds against approved criteria (KT-191)", () => {
  it("adds them to a ticket whose own text states none, so the prompt, the Spec tab and the certifier hold the same", async () => {
    const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-9] Build the thing\n  Make built.txt say ok.\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");
      const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "CERT-9"), title: "Build the thing" });
      run.registry.recordRunEvent("intake.criteria_approved", { ticket: "CERT-9", approved_by: "op", drafted_by: "claude-code", criteria: [{ ac_id: "CERT-9-AC1", line: "CERT-9-AC1: given the project, when the checks run, then built.txt says ok (check: command.test_unit::built says ok)." }] }, { kind: "operator", component: "op" });
      let prompt = "";
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (u, w, p, d) => { prompt = readFileSync(p, "utf8"); writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.match(prompt, /Acceptance criteria \(approved on the floor\):\nCERT-9-AC1: given the project/);
      const s = spec(run.runDir, "CERT-9");
      assert.deepEqual(s.criteria?.map((c) => [c.ac_id, c.check_ref]), [["CERT-9-AC1", "built says ok"]]);
      assert.ok(readEventLog(join(run.runDir, "events.jsonl")).some((e) => e.type === "certify.decided"), "certified against them");
    } finally {
      f.cleanup();
    }
  });
});

describe("approved criteria replace a ticket's own (AW-99)", () => {
  it("holds the unit to the criteria approved when it was taken in, not to those its split block carries", async () => {
    const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      // A split's block names a check this project never runs locally; the floor drafted and approved provable ones.
      const block = JSON.stringify({ acceptance_criteria: [{ ac_id: "OLD-1", given: "x", when: "y", then: "z", priority: "must", check: "command.ci_only", check_ref: "test_never_found" }] });
      writeFileSync(join(f.root, "kanban.md"), `## Ready\n- [CERT-10] Build the thing\n  Make built.txt say ok.\n  \`\`\`tera-unit\n  ${block}\n  \`\`\`\n\n## Done\n`);
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "setup");
      const run = intake({ consumerRoot: f.root, sourceKey: trackerSourceKey("kanban", "CERT-10"), title: "Build the thing" });
      run.registry.recordRunEvent("intake.criteria_approved", { ticket: "CERT-10", approved_by: "op", drafted_by: "codex", criteria: [{ ac_id: "CERT-10-AC1", line: "CERT-10-AC1: given the project, when the checks run, then built.txt says ok (check: command.test_unit::built says ok)." }] }, { kind: "operator", component: "op" });
      let prompt = "";
      const none = new NoneHarnessClient();
      const agent: HarnessClient = {
        run: async (u, w, p, d) => { prompt = readFileSync(p, "utf8"); writeFileSync(join(w, "built.txt"), "ok\n"); return none.run(u, w, p, d); },
        resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i),
      };
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.match(prompt, /Acceptance criteria \(approved on the floor; these replace any the ticket states above\):\nCERT-10-AC1/);
      assert.deepEqual(spec(run.runDir, "CERT-10").criteria?.map((c) => c.ac_id), ["CERT-10-AC1"], "the block's OLD-1 is not what the unit is held to");
      // The certifier judges the approved criterion (this fixture's check writes no per-test report), never the block's.
      const decided = readEventLog(join(run.runDir, "events.jsonl")).filter((e) => e.type === "certify.decided").at(-1)!.payload as { reasons: { ac_id?: string }[] };
      assert.deepEqual(decided.reasons.map((r) => r.ac_id), ["CERT-10-AC1"]);
    } finally {
      f.cleanup();
    }
  });
});

describe("the floor drafts in the background and takes the ticket as drafted (KT-191)", () => {
  let root: string;
  let floor: TestFloor;
  const drafted: string[] = [];
  // The agent's answer for the next draft; the test settles it when it chooses.
  let answer: (d: CriteriaDraft) => void = () => undefined;
  let drafter: ((t: DraftTicket) => Promise<CriteriaDraft>) | undefined;
  // Why the policy could not prove criteria a person wrote; none unless a test sets some.
  let problems: string[] = [];
  before(async () => {
    root = repo();
    drafter = async (t) => { drafted.push(t.key); return new Promise<CriteriaDraft>((settle) => { answer = settle; }); };
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: ["Backlog"] },
      // Read on each request, as the live floor reads the agent chosen now; undefined once a test takes the agent away.
      get draftCriteria() { return drafter as (t: DraftTicket) => Promise<CriteriaDraft>; },
      criteriaProblems: async () => problems,
    };
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "aud", roles: ["auditor"] }] } }, { controls });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });
  const post = (path: string, body: unknown) => floor.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const draftOf = async (key: string): Promise<unknown> => (JSON.parse((await floor.call("/api/tracker/backlog")).body) as { tickets: { key: string; draft?: unknown }[] }).tickets.find((t) => t.key === key)?.draft;
  /** The backlog once the background job has settled: bounded, since the job only awaits local work after the answer. */
  const settled = async (key: string): Promise<unknown> => {
    for (let i = 0; i < 50; i++) {
      const d = await draftOf(key) as { kind?: string } | undefined;
      if (d?.kind !== "drafting") return d;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`${key} is still drafting`);
  };

  it("is only for those who may enter work", async () => {
    await floor.signIn("aud");
    assert.equal((await post("/api/actions/intake", { key: "DEMO-2" })).status, 403);
    assert.deepEqual(drafted, []);
  });

  it("takes a ticket that states its criteria at once, without drafting", async () => {
    await floor.signIn("op");
    const r = await post("/api/actions/intake", { key: "DEMO-4" });
    assert.equal(JSON.parse(r.body).outcome, "taken", r.body);
    assert.deepEqual(drafted, []);
  });

  it("answers at once, shows the ticket drafting, then takes it with the draft approved as drafted", async () => {
    await floor.signIn("op");
    const r = await post("/api/actions/intake", { key: "DEMO-2" });
    assert.equal(r.status, 202, r.body);
    assert.deepEqual(JSON.parse(r.body), { ok: true, outcome: "drafting", units: ["DEMO-2"] });
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Backlog\n- \[DEMO-2\]/, "the ticket stays in the backlog while drafting, so the loop cannot start it");
    assert.deepEqual(await draftOf("DEMO-2"), { kind: "drafting", since: (await draftOf("DEMO-2") as { since: string }).since, by: "op" });
    assert.equal((await post("/api/actions/intake", { key: "DEMO-2" })).status, 202, "a second send while drafting starts no second draft");
    assert.deepEqual(drafted, ["DEMO-2"]);
    answer({ ok: true, drafted_by: "claude-code", criteria: [{ given: "a", when: "b", then: "c", check: "command.test_unit", test: "t" }], set_aside: [{ line: 2, text: "References", why: "a heading, not a criterion" }] });
    assert.equal(await settled("DEMO-2"), undefined, "taken: no longer in the backlog");
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Ready[\s\S]*DEMO-2-AC1: given a, when b, then c \(check: command\.test_unit::t\)\./);
    const approved = loadFactoryEvents(root).find((e) => e.type === "intake.criteria_approved" && (e.payload as { ticket: string }).ticket === "DEMO-2")!;
    assert.deepEqual([(approved.payload as { approval: string }).approval, (approved.payload as { approved_by: string }).approved_by], ["automatic", "op"]);
    // A line the drafter set aside as not a criterion goes with the approval, where a person can see it.
    assert.deepEqual((approved.payload as { set_aside?: unknown }).set_aside, [{ line: 2, text: "References", why: "a heading, not a criterion" }]);
  });

  it("takes a ticket whose draft fell short without criteria, so its inspector drafts them in the loop instead of the ticket waiting (ADR-095)", async () => {
    writeFileSync(join(root, "kanban.md"), readFileSync(join(root, "kanban.md"), "utf8").replace("## Backlog\n", "## Backlog\n- [DEMO-7] Short draft\n"));
    await floor.signIn("op");
    await post("/api/actions/intake", { key: "DEMO-7" });
    answer({ ok: false, detail: "The draft left out this criterion the ticket states: 2. Y.", criteria: [{ given: "a", when: "b", then: "c", check: "command.test_unit" }], drafted_by: "codex" });
    assert.equal(await settled("DEMO-7"), undefined, "taken: no longer in the backlog");
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Ready[\s\S]*\[DEMO-7\]/);
    assert.ok(!loadFactoryEvents(root).some((e) => e.type === "intake.criteria_approved" && (e.payload as { ticket: string }).ticket === "DEMO-7"), "nothing short is approved on its behalf");
  });

  it("refuses criteria a person wrote that the policy could not prove, leaving the ticket where it was (KT-238)", async () => {
    writeFileSync(join(root, "kanban.md"), readFileSync(join(root, "kanban.md"), "utf8").replace("## Backlog\n", "## Backlog\n- [DEMO-9] Unprovable\n"));
    const before = readFileSync(join(root, "kanban.md"), "utf8");
    problems = ["Criterion 1 names holdout.rule, but the project has no inspector to prove it; name a check and its test"];
    try {
      await floor.signIn("op");
      const r = await post("/api/actions/intake", { key: "DEMO-9", criteria: [{ given: "a", when: "b", then: "c", check: "holdout.rule" }] });
      assert.equal(r.status, 409);
      assert.deepEqual([JSON.parse(r.body).failure_mode, JSON.parse(r.body).detail], ["control.bad_criterion", `${problems[0]}.`]);
      assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), before);
    } finally {
      problems = [];
    }
  });

  it("asks a person to write them when no agent is chosen", async () => {
    writeFileSync(join(root, "kanban.md"), readFileSync(join(root, "kanban.md"), "utf8").replace("## Backlog\n", "## Backlog\n- [DEMO-8] No agent\n"));
    drafter = undefined;
    await floor.signIn("op");
    const r = await post("/api/actions/intake", { key: "DEMO-8" });
    assert.equal(r.status, 409);
    assert.equal(JSON.parse(r.body).failure_mode, "control.no_drafting_agent");
    assert.equal((await post("/api/actions/intake", { key: "NOPE-1" })).status, 404);
  });

  it("renders a drafting ticket without a send button, and a short draft with why and a way to finish it", () => {
    const ticket = { key: "AW-12", title: "Remove the pipeline", description: null, state: "Backlog", labels: [], priority: null, url: null };
    const drafting = renderToString(<AvailableCard ticket={{ ...ticket, draft: { kind: "drafting", since: "2026-09-29T00:00:00Z", by: "op" } }} onTake={() => undefined} onFinish={() => undefined} />);
    assert.match(drafting, /Drafting its acceptance criteria/);
    assert.doesNotMatch(drafting, /Send to factory|draggable="true"/);
    const failed = renderToString(<AvailableCard ticket={{ ...ticket, draft: { kind: "failed", detail: "codex could not draft criteria: rate limited", criteria: [], drafted_by: null } }} onTake={() => undefined} onFinish={() => undefined} />);
    assert.match(failed, /Not started: codex could not draft criteria: rate limited[\s\S]*Finish its criteria/);
  });

  it("renders the dialog a person finishes: the draft, editable, why they are asked and one approve button", () => {
    const html = renderToString(<CriteriaReview ticketKey="SHOP-7" title="Export invoices" onDone={() => undefined} onCancel={() => undefined} initial={{ criteria: [{ given: "an invoice", when: "exported", then: "a CSV row", check: "command.test_unit", test: "exports a row" }], draftedBy: "claude-code", note: "The draft left out this criterion the ticket states: 2. Totals." }} />);
    assert.match(html, /role="dialog" aria-modal="true"[\s\S]*What done means for SHOP-7[\s\S]*Export invoices[\s\S]*Drafted by claude-code\.[\s\S]*left out this criterion the ticket states: 2\. Totals\./);
    assert.match(html, /aria-label="Criterion 1: Given" placeholder="Given" value="an invoice"/);
    assert.match(html, /aria-label="Criterion 1: test name" placeholder="Test name" value="exports a row"/);
    assert.match(html, /<button type="button" class="action__button action__button--primary">Approve and start<\/button>/);
  });
});
