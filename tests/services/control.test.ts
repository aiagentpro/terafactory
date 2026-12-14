// (W6-FLOOR-004): the closed action set's services. Stop a unit or
// the line, resume, take a named recovery only after its change happened,
// and add work to kanban.md. FR-FLOOR-04, ADR-042.

import { describe, it, beforeEach, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { ControlError, MAX_CRITERIA, addWorkNow, criterionLines, recoverNow, resumeLineNow, stopLineNow, stopUnitNow, type ControlDeps } from "../../cli/src/services/control.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { attemptPromptPath, ticketSection } from "../../cli/src/loop/prompt.ts";
import { KanbanMdTracker } from "../../cli/src/loop/kanban-tracker.ts";
import { criteriaFromDescription } from "../../cli/src/loop/traceability.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { haltLogDir } from "../../cli/src/runtime/runtime-state.ts";
import type { Identity } from "../../cli/src/floor/auth.ts";
import type { Issue } from "../../cli/src/loop/workflow.ts";
import { SAMPLE_POLICY, seedSampleFloor } from "../floor/sample-floor.ts";

const OP: Identity = { id: "op", roles: ["admin", "engineering_lead"], provider: "local" };
const runDir = (root: string, run: string): string => join(root, ".terafactory", "runtime", "runs", run);
const state = (root: string) => projectFactoryState(loadFactoryEvents(root), { now: new Date() });
const actions = (root: string, run: string) =>
  readEventLog(eventsPath(runDir(root, run))).filter((e) => e.type === "operator_action").map((e) => e.payload as { action: string; target: string; outcome: string; roles: string[] });

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ControlError, `expected ControlError, got ${String(e)}`);
    return e.failure_mode;
  }
  assert.fail("expected a refusal");
}
async function refusalAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof ControlError, `expected ControlError, got ${String(e)}`);
    return e.failure_mode;
  }
  assert.fail("expected a refusal");
}

const issue = (description: string): Issue => ({
  id: "1", native_ref: null, identifier: "KT-201", title: "Prorate upgrades", description, priority: null, state: "Ready",
  branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], dispatchable: true, created_at: null, updated_at: null,
});

function deps(over: Partial<ControlDeps> = {}): ControlDeps {
  return { currentPolicyDigest: async () => SAMPLE_POLICY, currentTicket: async () => null, environmentHealthy: async () => false, ...over };
}

describe("stopping", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tera-control-"));
    seedSampleFloor(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("stops one unit: operator_stop naming resume, a halt-log entry for the unit, and who did it", () => {
    stopUnitNow(root, "KT-203", OP, "wrong branch");
    const u = state(root).units["KT-203"]!;
    assert.equal(u.state, "halted");
    const { at, ...halt } = u.halt!;
    assert.deepEqual(halt, { halt_code: "operator_stop", gate: null, loop_count: 0, recovery_actions: ["resume"] });
    assert.ok(at && Date.parse(at) > 0, "when it stopped is on record");
    const entries = readdirSync(haltLogDir(root)).map((f) => parseYaml(readFileSync(join(haltLogDir(root), f), "utf8")) as { failure_mode: string; context: Record<string, string> });
    const entry = entries.find((e) => e.context.unit_id === "KT-203");
    assert.equal(entry?.failure_mode, "operator_stop");
    assert.equal(entry?.context.reason, "wrong branch");
    assert.deepEqual(actions(root, "RUN-KT-203").map((a) => [a.action, a.target, a.outcome, a.roles]), [["stop_unit", "KT-203", "stopped", ["admin", "engineering_lead"]]]);
  });

  it("refuses to stop a unit that is finished, already stopped, or not on the floor", () => {
    assert.equal(refusal(() => stopUnitNow(root, "KT-188", OP, "x")), "control.not_stoppable");
    assert.equal(refusal(() => stopUnitNow(root, "KT-196", OP, "x")), "control.not_stoppable", "certified work is done (KT-156)");
    assert.equal(refusal(() => stopUnitNow(root, "KT-201", OP, "x")), "control.not_stoppable");
    assert.equal(refusal(() => stopUnitNow(root, "NOPE-1", OP, "x")), "control.unit_not_found");
  });

  it("stops the line and resumes exactly the units a person stopped, each where it was", () => {
    const before = state(root);
    const stopped = stopLineNow(root, OP, "release freeze");
    const expected = Object.entries(before.units).filter(([, u]) => !["halted", "certified", "released", "superseded"].includes(u.state)).map(([id]) => id).sort();
    assert.deepEqual(stopped, expected);
    assert.ok(!stopped.includes("KT-196") && !stopped.includes("GH-80"), "stopping the line leaves certified work certified (KT-156)");
    const mid = state(root);
    assert.equal(mid.line?.stopped, true);
    assert.equal(mid.line?.by, "op");
    assert.ok(stopped.every((id) => mid.units[id]!.state === "halted"));
    assert.equal(mid.units["KT-201"]!.halt?.halt_code, "attempts_exhausted", "a unit stopped for its own reason keeps that reason");

    assert.deepEqual(resumeLineNow(root, OP), stopped);
    const after = state(root);
    assert.equal(after.line?.stopped, false);
    // A queued unit re-plans; one past building re-verifies through building, where the loop continues it (recovery.ts).
    const reentry = (s: string): string => (s === "queued" ? "planned" : s === "verifying" || s === "certified" || s === "releasing" ? "building" : s);
    for (const id of stopped) assert.equal(after.units[id]!.state, reentry(before.units[id]!.state), `${id} resumes where it stopped`);
    assert.equal(after.units["KT-201"]!.state, "halted", "resuming the line never clears another stop");
    assert.equal(refusal(() => resumeLineNow(root, OP)), "control.nothing_to_do");
  });

  it("starts a stopped line even when each stopped unit was already resumed on its own (testbed 2026-10-03)", async () => {
    const stopped = stopLineNow(root, OP, "fix the build");
    for (const id of stopped) await recoverNow(root, id, "resume", OP, {} as ControlDeps);
    assert.equal(state(root).line?.stopped, true, "resuming every unit by hand leaves the line itself stopped");
    assert.deepEqual(resumeLineNow(root, OP), []);
    assert.equal(state(root).line?.stopped, false, "so the loop takes work again");
    assert.equal(refusal(() => resumeLineNow(root, OP)), "control.nothing_to_do");
  });

  it("refuses to stop an empty line", () => {
    const empty = mkdtempSync(join(tmpdir(), "tera-control-empty-"));
    assert.equal(refusal(() => stopLineNow(empty, OP, "x")), "control.nothing_to_do");
    rmSync(empty, { recursive: true, force: true });
  });
});

describe("recovering", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tera-recover-"));
    seedSampleFloor(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("takes only a recovery the HALT names, and only on a stopped unit", async () => {
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-201", "resume", OP, deps())), "control.recovery_not_named");
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-203", "resume", OP, deps())), "control.not_halted");
  });

  it("says what to do next when the unit is still in progress rather than stopped", async () => {
    await assert.rejects(() => recoverNow(root, "KT-203", "resume", OP, deps()), /KT-203 is \w+, not stopped: it is still in progress, and a recovery applies once it stops, or after you stop it \(terafactory stop KT-203\)/);
  });

  it("change_policy: refused while the policy digest is unchanged, re-verifies once it changed", async () => {
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-201", "change_policy", OP, deps())), "recovery_no_relevant_change");
    assert.equal(state(root).units["KT-201"]!.state, "halted", "a refused recovery changes nothing");
    assert.match(actions(root, "RUN-KT-201").at(-1)!.outcome, /^refused/);
    const effect = await recoverNow(root, "KT-201", "change_policy", OP, deps({ currentPolicyDigest: async () => `sha256:${"b".repeat(64)}` }));
    assert.equal(effect, "policy_changed_reverified");
    assert.equal(state(root).units["KT-201"]!.state, "building", "re-verified by the loop from building (KT-206)");
  });

  it("correct_input: refused until the ticket differs from the one the agent was given", async () => {
    const promptPath = attemptPromptPath(runDir(root, "RUN-KT-201"), "KT-201", 1);
    mkdirSync(join(promptPath, ".."), { recursive: true });
    writeFileSync(promptPath, `# Workflow\n\n${ticketSection(issue("Round half up."))}\n\n## AGENTS.md\n\n…\n`);
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-201", "correct_input", OP, deps({ currentTicket: async () => issue("Round half up.") }))), "recovery_no_relevant_change");
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-201", "correct_input", OP, deps())), "recovery_no_relevant_change", "a ticket no longer active is no correction");
    const effect = await recoverNow(root, "KT-201", "correct_input", OP, deps({ currentTicket: async () => issue("Round half to even; see AC-2.") }));
    assert.equal(effect, "replanned");
    assert.equal(state(root).units["KT-201"]!.state, "planned");
  });

  it("correct_input: a ticket that names a CI run the platform can now read is a change, though its text is the same (KT-446)", async () => {
    const named = issue("Fix the failing E2E tests, see run 37902630655.");
    const promptPath = attemptPromptPath(runDir(root, "RUN-KT-201"), "KT-201", 1);
    mkdirSync(join(promptPath, ".."), { recursive: true });
    writeFileSync(promptPath, `# Workflow\n\n${ticketSection(named)}\n\n## AGENTS.md\n\n…\n`);
    // No git host here, so there is no run to read: still no relevant change.
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-201", "correct_input", OP, deps({ currentTicket: async () => named }))), "recovery_no_relevant_change");
    // With one, and a prompt that did not carry what the platform read, it is a change.
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n");
    assert.equal(await recoverNow(root, "KT-201", "correct_input", OP, deps({ currentTicket: async () => named })), "replanned");
  });

  it("correct_input: not a change when the last prompt already carried what the platform read (KT-446)", async () => {
    const named = issue("Fix the failing E2E tests, see run 37902630655.");
    const promptPath = attemptPromptPath(runDir(root, "RUN-KT-201"), "KT-201", 1);
    mkdirSync(join(promptPath, ".."), { recursive: true });
    writeFileSync(promptPath, `# Workflow\n\n${ticketSection(named)}\n\n## Evidence terafactory fetched for this ticket\n\n…\n`);
    writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: github\n");
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-201", "correct_input", OP, deps({ currentTicket: async () => named }))), "recovery_no_relevant_change");
  });

  it("correct_input on a spec or brief is new work, not a recovery", async () => {
    const dir = runDir(root, "RUN-SPEC");
    const r = RunRegistry.create(dir, "spec:docs/specs/billing.md", { kind: "system", component: "scheduler" }, SAMPLE_POLICY, { runId: "RUN-SPEC" });
    r.recordHalt("SPEC-1", { code: "input_invalid" }, { kind: "system", component: "scheduler" });
    assert.equal(await refusalAsync(() => recoverNow(root, "SPEC-1", "correct_input", OP, deps())), "control.new_work_required");
  });

  it("repair_environment: refused while doctor fails, resumes once it passes", async () => {
    const r = RunRegistry.resume(runDir(root, "RUN-KT-203"));
    r.recordHalt("KT-203", { code: "harness_unavailable" }, { kind: "system", component: "scheduler" });
    assert.deepEqual(state(root).units["KT-203"]!.halt?.recovery_actions, ["repair_environment"], "the default recovery comes from guardrails.md");
    assert.equal(await refusalAsync(() => recoverNow(root, "KT-203", "repair_environment", OP, deps())), "recovery_no_relevant_change");
    assert.equal(await recoverNow(root, "KT-203", "repair_environment", OP, deps({ environmentHealthy: async () => true })), "environment_repaired");
    assert.equal(state(root).units["KT-203"]!.state, "building");
  });

  it("resume after a person's stop needs no other change", async () => {
    stopUnitNow(root, "GH-84", OP, "pause");
    assert.equal(await recoverNow(root, "GH-84", "resume", OP, deps()), "resumed");
    assert.equal(state(root).units["GH-84"]!.state, "building");
  });
});

describe("adding work", () => {
  let root: string;
  const work = { trackerKind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO" };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tera-add-"));
    writeFileSync(join(root, "kanban.md"), "# Board\n\n## Ready\n- [DEMO-1] First card\n\n## Done\n- [DEMO-7] Old card\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("appends a card under the active state with the next key, and records the intake under the loop's source key", () => {
    const key = addWorkNow(root, OP, { ...work, title: "Export invoices as CSV" });
    assert.equal(key, "DEMO-8");
    assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), "# Board\n\n## Ready\n- [DEMO-1] First card\n- [DEMO-8] Export invoices as CSV\n\n## Done\n- [DEMO-7] Old card\n");
    const s = state(root);
    const run = Object.entries(s.runs).find(([, r]) => r.source === "tracker:kanban:DEMO-8");
    assert.ok(run, "the intake is recorded under the source key the loop derives for the card");
    assert.deepEqual(actions(root, run[0]).map((a) => [a.action, a.target]), [["intake", "DEMO-8"]]);
  });

  it("keeps a title on one line and refuses an empty one", () => {
    addWorkNow(root, OP, { ...work, title: "Fix [link]\n- [DEMO-99] injected" });
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /^- \[DEMO-8\] Fix link - DEMO-99 injected$/m);
    assert.equal(refusal(() => addWorkNow(root, OP, { ...work, title: "  " })), "control.nothing_to_do");
  });

  it("writes the description and acceptance criteria the loop then reads back exactly (KT-185)", async () => {
    const key = addWorkNow(root, OP, {
      ...work, title: "Multiply", description: "Export multiply from src/add.js.\n- [DEMO-99] not a card\n## not a heading",
      criteria: [
        { given: "2 and 3", when: "multiply is called", then: "it returns 6", check: "command.test_unit", test: "multiplies" },
        { given: "a negative", when: "multiply is called", then: "the sign is kept", check: "command.test_unit" },
      ],
    });
    assert.equal(key, "DEMO-8");
    const text = readFileSync(join(root, "kanban.md"), "utf8");
    assert.match(text, /- \[DEMO-8\] Multiply\n  Export multiply from src\/add\.js\.\n  - \[DEMO-99\] not a card\n  ## not a heading\n  DEMO-8-AC1: given 2 and 3, when multiply is called, then it returns 6 \(check: command\.test_unit::multiplies\)\.\n  DEMO-8-AC2: given a negative, when multiply is called, then the sign is kept \(check: command\.test_unit\)\.\n/);
    const [issue] = await new KanbanMdTracker(join(root, "kanban.md")).fetchIssuesByIds(["DEMO-8"]);
    assert.deepEqual(criteriaFromDescription(issue!.description)?.map((c) => [c.ac_id, c.given, c.when, c.then, c.check, c.check_ref ?? null]), [
      ["DEMO-8-AC1", "2 and 3", "multiply is called", "it returns 6", "command.test_unit", "multiplies"],
      ["DEMO-8-AC2", "a negative", "multiply is called", "the sign is kept", "command.test_unit", null],
    ]);
    assert.deepEqual((await new KanbanMdTracker(join(root, "kanban.md")).fetchIssuesByIds(["DEMO-99"])), [], "an indented line cannot forge a card");
  });

  it("refuses a criterion that would not read back as typed, writing nothing (KT-185)", () => {
    const before = readFileSync(join(root, "kanban.md"), "utf8");
    const ok = { given: "x", when: "y", then: "z", check: "command.test_unit" };
    for (const bad of [{ ...ok, then: "" }, { ...ok, given: "a, when b" }, { ...ok, then: "c (check: command.lint)" }, { ...ok, when: "one\ntwo" }, { ...ok, check: "" }, { ...ok, check: "holdout.acceptance", test: "named" }]) {
      assert.equal(refusal(() => addWorkNow(root, OP, { ...work, title: "T", criteria: [bad] })), "control.bad_criterion", JSON.stringify(bad));
    }
    assert.equal(refusal(() => addWorkNow(root, OP, { ...work, title: "T", criteria: Array.from({ length: MAX_CRITERIA + 1 }, () => ok) })), "control.bad_criterion");
    // A ticket stating more than 20 criteria is carried whole (ADR-097).
    assert.equal(criterionLines("T-1", Array.from({ length: 21 }, () => ok)).length, 21);
    assert.equal(readFileSync(join(root, "kanban.md"), "utf8"), before, "refused criteria wrote nothing");
    // A holdout criterion names no test: its proof is the inspector's file named by its id (ADR-070).
    const holdout = addWorkNow(root, OP, { ...work, title: "H", criteria: [{ ...ok, check: "holdout.rule" }] });
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), new RegExp(`${holdout}-AC1: given x, when y, then z \\(check: holdout\\.rule\\)\\.`));
    // A test named with parentheses reads back whole: not refused.
    const key = addWorkNow(root, OP, { ...work, title: "P", criteria: [{ ...ok, test: "conflict log (FR-6) > keeps 10" }] });
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), new RegExp(`${key}-AC1: given x, when y, then z \\(check: command\\.test_unit::conflict log \\(FR-6\\) > keeps 10\\)\\.`));
  });

  it("points to the tracker when work enters by assignment", () => {
    try {
      addWorkNow(root, OP, { ...work, trackerKind: "jira", assignee: "terafactory-bot", title: "x" });
      assert.fail("expected a refusal");
    } catch (e) {
      assert.ok(e instanceof ControlError);
      assert.equal(e.failure_mode, "control.add_work_in_tracker");
      assert.match(e.message, /Assign the issue in jira to terafactory-bot/);
    }
    // GitHub takes an issue by its label (ADR-100).
    assert.throws(() => addWorkNow(root, OP, { ...work, trackerKind: "github", title: "x" }), (e: unknown) =>
      e instanceof ControlError && /^Add the terafactory label to the issue in github, or send it from the Backlog; the line picks it up on its next poll\.$/.test(e.message));
  });
});

describe("two processes on one run", () => {
  it("a transition from a stale registry sees the other process's stop and is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-xproc-"));
    seedSampleFloor(root);
    const loopSide = RunRegistry.resume(runDir(root, "RUN-KT-199"));
    stopUnitNow(root, "KT-199", OP, "stop");
    assert.throws(() => loopSide.transitionUnit("KT-199", "certified", { kind: "system", component: "certifier" }), /halted/);
    rmSync(root, { recursive: true, force: true });
  });
});
