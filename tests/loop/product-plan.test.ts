// (FR-GREEN-02, J15, ADR-105 §3, ADR-109): a new product
// planned from its description. The description is one planning unit in the
// factory's own queue, planned once however often it is sent; the agent first
// writes how it reads the description, every time, and a question to research
// is read back with nothing planned. A plan is validated like any split; its stories land in the
// project's tracker under their epics and all wait in the backlog until the
// plan is approved by sending the walking skeleton. Real git, kanban.md, the
// none adapters and a scripted agent, through runOnce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { stringify as toYaml } from "yaml";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { FACTORY_QUEUE_PATH, withdraw } from "../../cli/src/loop/factory-queue.ts";
import { productPlanSink } from "../../cli/src/loop/plan-sink.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { describedIn, planDescription, planInProgress, planUnitId, ProductPlanError, productPlanStatus, startProductPlan, withAskedWords, withStories } from "../../cli/src/services/product-plan.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { attemptPromptPath } from "../../cli/src/loop/prompt.ts";
import { ticketText } from "../../cli/src/loop/traceability.ts";
import { epicLineOf } from "../../cli/src/services/backlog.ts";
import { discardPlan, PlanDiscardError } from "../../cli/src/services/plan-discard.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const DESCRIPTION = "A web app where branch staff look up a customer's cards, freeze a lost card and order a replacement, signed in with the company's SSO.";
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }).stdout.trim();

/** The agent's plan for the planning unit: the skeleton, then a story that builds on it. */
const plan = (parent: string) => ({
  schema_version: 1, parent,
  children: [
    { ref: "skeleton", epic: "Foundation", title: "Walking skeleton: the app builds, tests and serves its health page", acceptance_criteria: [{ ac_id: "SK-1", given: "a fresh checkout", when: "the tests run", then: "they pass and /health answers 200", priority: "must", check: "command.test_unit", check_ref: "health.answers" }], predicted_files: ["src/app.ts"], risk: { level: "low" } },
    { ref: "freeze", epic: "Cards", title: "Freeze a lost card", depends_on: ["skeleton"], acceptance_criteria: [{ ac_id: "FR-1", given: "an active card", when: "staff freeze it", then: "its status is frozen and the change is logged", priority: "must", check: "command.test_unit", check_ref: "card.freeze" }], predicted_files: ["src/cards.ts"], risk: { level: "medium" } },
  ],
});

/** The agent's reading of a description that asks for no software (ADR-109). */
const TRIAGE = { schema_version: 1, kind: "research", reason: "This asks who to sell to and how to reach them: a question to research, not software to build.", suggested_description: "A sales desk where the team keeps example-co's products and prices, the schools it targets, and each lead's next step." };

/** The agent's reading of a description that asks for software, written before its plan. */
const SOFTWARE = { schema_version: 1, kind: "software", reason: "Branch staff asked for a card desk: the plan builds it, sign-in first." };
const writePlan = (u: string, w: string): void => writeFileSync(join(w, "unit-plan.yaml"), toYaml(plan(u)));
const readAndPlan = (u: string, w: string): void => (writeFileSync(join(w, "plan-triage.yaml"), toYaml(SOFTWARE)), writePlan(u, w));

function planningAgent(write: (unit: string, workspace: string) => void = readAndPlan): HarnessClient {
  const none = new NoneHarnessClient();
  // A retry resumes the session: it writes again, in the same workspace.
  let last: [string, string] | null = null;
  return {
    run: async (u, w, p, d) => {
      last = [u, w];
      write(u, w);
      return none.run(u, w, p, d);
    },
    resume: (i, p) => (last && write(...last), none.resume(i, p)), stop: (i) => none.stop(i), events: (i) => none.events(i),
  };
}

describe("a new product planned from its description (KT-640)", () => {
  it("queues one planning unit for a description, however often it is sent, asking for the skeleton on the declared stack first", () => {
    const f = fixtureRepo(PROJECT);
    try {
      const first = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, stack: "TypeScript, Next.js and PostgreSQL", activeState: "Ready" });
      assert.deepEqual(first, { unit: planUnitId(DESCRIPTION), queued: true });
      assert.equal(startProductPlan(f.root, { product: "Card desk", description: `  ${DESCRIPTION}\n`, activeState: "Ready" }).queued, false, "the same description plans once");
      assert.throws(() => startProductPlan(f.root, { product: "Card desk", description: "An app.", activeState: "Ready" }), ProductPlanError);
      const asked = planDescription("Card desk", DESCRIPTION, "TypeScript, Next.js and PostgreSQL");
      assert.match(asked, /Write no code\./);
      assert.match(asked, /Read the description first, and before anything else write `plan-triage\.yaml`[\s\S]*whatever you find; a plan written without it is sent back[\s\S]*`kind: software`[\s\S]*`kind: research`[\s\S]*even when it would also be served by software[\s\S]*Write `unit-plan\.yaml`/, "the reading comes first, every time");
      assert.match(asked, /give each child an `epic`/);
      assert.match(asked, /At its top, `stack`: the `name` of the stack the plan builds on and its `source`: `declared` when the Engineering Lead declared it, `described` when the description names it, else `assumed`/, "the stack is named once, with where it came from (KT-735)");
      assert.match(asked, /No story may make an earlier story's criterion false[\s\S]*give it `revises`: each earlier story's `ref` \(one it depends on\) and `why`/, "a later story never breaks an earlier one silently (KT-734)");
      assert.match(planDescription("Card desk", DESCRIPTION, undefined, false, { existing: true }), /`code` when it is what the project's code already uses/, "a project with code builds on its own stack");
      assert.equal(describedIn(asked), DESCRIPTION, "the person's words are read back from the unit");
      const confirmed = planDescription("Card desk", DESCRIPTION, undefined, true);
      assert.doesNotMatch(confirmed, /plan-triage/, "words the person confirmed are planned as written");
      assert.notEqual(planUnitId(DESCRIPTION, true), planUnitId(DESCRIPTION), "a confirmed description is its own unit");
      assert.match(asked, /The first child is the walking skeleton, on TypeScript, Next\.js and PostgreSQL, the stack the Engineering Lead declared/);
      assert.match(readFileSync(join(f.root, FACTORY_QUEUE_PATH), "utf8"), /^- \[PLAN-[0-9A-F]{10}\] Plan Card desk from its description #plan$/m);
      startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready", confirmed: true });
      assert.match(readFileSync(join(f.root, FACTORY_QUEUE_PATH), "utf8"), /^- \[PLAN-[0-9A-F]{10}\] Plan Card desk from its description #plan #plan-confirmed$/m, "confirmed words are labelled so");
    } finally {
      f.cleanup();
    }
  });

  it("splits at once into the project's backlog under its epics, every story waiting until the plan is approved", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready" });
      const r = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent() });
      const planned = r.dispatched.find((d) => d.identifier === unit)!;
      assert.equal(planned.kind, "decomposed", "a planning unit is not asked to build first");
      const children = planned.kind === "decomposed" ? planned.children : [];
      assert.equal(children.length, 2);
      const board = readFileSync(join(f.root, "kanban.md"), "utf8");
      const section = (name: string) => board.slice(board.indexOf(`## ${name}`), board.indexOf("\n## ", board.indexOf(`## ${name}`) + 1) >>> 0);
      assert.doesNotMatch(section("Ready"), /Walking skeleton/, "nothing starts before the plan is approved");
      assert.match(section("Backlog"), new RegExp(`\\[${children[0]}\\] Walking skeleton[\\s\\S]*Epic: Foundation`));
      assert.match(section("Backlog"), new RegExp(`\\[${children[1]}\\] Freeze a lost card[\\s\\S]*Epic: Cards[\\s\\S]*Blocked by: ${children[0]}`), "the rest waits in the backlog, after the skeleton");
      assert.match(board, new RegExp(`Parent: ${unit}`));
      // The planning ticket works to terafactory's planning standard work, named by its digest (ADR-109).
      const prompt = readFileSync(attemptPromptPath(join(f.root, ".terafactory", "runtime", "runs", planned.runId), unit, 1), "utf8");
      assert.match(prompt, /## Standard work: Planning a product\n\n<!-- standard work: skill product-planning sha256:[0-9a-f]{64} -->/);
      assert.match(prompt, /You are planning Card desk from the description its team gave/);
      assert.match(prompt, /## Reference: story-splitting[\s\S]*Slice through, never across/);
      const events = loadFactoryEvents(f.root);
      const decomposed = events.find((e) => e.type === "unit.decomposed" && e.unit_id === unit)!.payload as { reading?: string; description?: string };
      assert.deepEqual([decomposed.reading, decomposed.description], [SOFTWARE.reason, DESCRIPTION], "the plan keeps its reading and the words it was asked (KT-712)");
      assert.deepEqual(productPlanStatus(events, () => false), { kind: "proposed", unit, skeleton: children[0], stories: 2, epics: [{ title: "Foundation", stories: 1 }, { title: "Cards", stories: 1 }], description: DESCRIPTION, reading: SOFTWARE.reason }, "reviewed against the words asked and how they were read (KT-713)");
      assert.deepEqual(productPlanStatus(events, (k) => k === children[0]), { kind: "approved", unit, skeleton: children[0] }, "sending the skeleton approves the plan");
      const older = { kind: "proposed", unit, skeleton: children[0]!, stories: 2, epics: [] } as const;
      assert.equal((withAskedWords(older, (u) => ticketText(join(f.root, ".terafactory", "runtime", "runs", planned.runId), u)) as { description?: string }).description, DESCRIPTION, "a plan recorded before its words still quotes them, from its ticket text");
      const titled = withStories(productPlanStatus(events, () => false), events, (key) => { const title = ({ [children[0]!]: "Walking skeleton", [children[1]!]: "Freeze a lost card" } as Record<string, string>)[key]; return title ? { title } : undefined; });
      assert.deepEqual(titled.kind === "proposed" && titled.items, [{ key: children[0], title: "Walking skeleton", epic: "Foundation" }, { key: children[1], title: "Freeze a lost card", epic: "Cards" }], "what approving commits to, by title and epic");
      const again = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent() });
      assert.ok(!again.dispatched.some((d) => d.identifier === unit && d.kind === "decomposed"), "a planned product is never planned again");
    } finally {
      f.cleanup();
    }
  });

  it("reads a question to research back with the product that would serve it, and plans nothing", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const asked = "Please check the website example-co.ai, find the customers we can sell to, when to sell and how to reach them.";
      const { unit } = startProductPlan(f.root, { product: "Sales", description: asked, activeState: "Ready" });
      const r = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent((_u, w) => writeFileSync(join(w, "plan-triage.yaml"), toYaml(TRIAGE))) });
      assert.deepEqual(r.dispatched.find((d) => d.identifier === unit), { identifier: unit, runId: r.dispatched[0]!.runId, kind: "triaged", reading: "research" });
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /- \[/, "no story raised");
      const status = productPlanStatus(loadFactoryEvents(f.root), () => false);
      assert.deepEqual(status, { kind: "triaged", unit, reading: "research", reason: TRIAGE.reason, description: asked, suggested_description: TRIAGE.suggested_description });
      // The person confirms their words: planned as written, as its own unit.
      const confirmed = startProductPlan(f.root, { product: "Sales", description: asked, activeState: "Ready", confirmed: true });
      assert.equal(confirmed.queued, true);
      assert.doesNotMatch(readFileSync(join(f.root, FACTORY_QUEUE_PATH), "utf8").split(`[${confirmed.unit}]`)[1]!, /plan-triage/);
    } finally {
      f.cleanup();
    }
  });

  it("sends back a plan written without its reading, and raises none of it however often it comes (KT-712)", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready" });
      const r = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent(writePlan) });
      const planned = r.dispatched.find((d) => d.identifier === unit)!;
      assert.equal(planned.kind === "halted" && planned.reason, "unit_plan_invalid");
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /- \[/, "no story raised");
      const retry = readFileSync(attemptPromptPath(join(f.root, ".terafactory", "runtime", "runs", planned.runId), unit, 2), "utf8");
      assert.match(retry, /you wrote unit-plan\.yaml without plan-triage\.yaml\. Read the description first/);
    } finally {
      f.cleanup();
    }
  });

  it("raises nothing when the reading finds no software, even with a plan beside it (KT-712)", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Sales", description: "Please check the website example-co.ai, find the customers we can sell to, when to sell and how to reach them.", activeState: "Ready" });
      const r = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent((u, w) => (writeFileSync(join(w, "plan-triage.yaml"), toYaml(TRIAGE)), writePlan(u, w))) });
      assert.equal(r.dispatched.find((d) => d.identifier === unit)?.kind, "triaged");
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /- \[/, "the plan beside it is never raised");
      const again = startProductPlan(f.root, { product: "Sales", description: "Please check the website example-co.ai, find the customers we can sell to, when to sell and how to reach them.", activeState: "Ready" });
      assert.deepEqual([again.unit === unit, again.queued], [false, true], "the same words sent again after their reading are read afresh, never answered by the old unit (KT-732)");
    } finally {
      f.cleanup();
    }
  });

  it("records the plan's stack and the stories that change an earlier one, for the review (KT-734, KT-735)", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready", confirmed: true });
      const noted = (u: string) => {
        const p = plan(u) as ReturnType<typeof plan> & { stack?: unknown };
        p.stack = { name: "TypeScript, Next.js and PostgreSQL", source: "assumed" };
        (p.children[1] as Record<string, unknown>)["revises"] = [{ ref: "skeleton", why: "the health page now needs a signed-in user" }];
        return p;
      };
      const r = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent((u, w) => writeFileSync(join(w, "unit-plan.yaml"), toYaml(noted(u)))) });
      const planned = r.dispatched.find((d) => d.identifier === unit)!;
      const children = planned.kind === "decomposed" ? planned.children : [];
      const status = productPlanStatus(loadFactoryEvents(f.root), () => false);
      assert.deepEqual(status.kind === "proposed" && [status.stack, status.revisions], [{ name: "TypeScript, Next.js and PostgreSQL", source: "assumed" }, [{ key: children[1], revises: children[0], why: "the health page now needs a signed-in user" }]]);
    } finally {
      f.cleanup();
    }
  });

  it("plans words the person confirmed as written, with no reading asked (KT-712)", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready", confirmed: true });
      const r = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent(writePlan) });
      assert.equal(r.dispatched.find((d) => d.identifier === unit)?.kind, "decomposed");
    } finally {
      f.cleanup();
    }
  });

  it("discards a plan waiting for review: its stories leave the backlog, and the same words are read afresh as a new unit (KT-714)", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready" });
      const planned = (await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent() })).dispatched.find((d) => d.identifier === unit)!;
      const children = planned.kind === "decomposed" ? planned.children : [];
      const tracker = { kind: "kanban", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready" };
      const po = { id: "po@example.test", roles: ["product_owner"] } as never;
      await assert.rejects(discardPlan(f.root, po, tracker, (k) => k === children[0]), (e: unknown) => e instanceof PlanDiscardError && /the plan was approved/.test(e.message), "an approved plan's stories are the team's work");
      assert.deepEqual(await discardPlan(f.root, po, tracker, () => false), { unit, stories: 2 });
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /- \[/, "every story left the backlog");
      const events = loadFactoryEvents(f.root);
      const action = events.find((e) => e.type === "operator_action" && e.unit_id === unit)!;
      assert.equal((action.payload as { action: string }).action, "discard_plan");
      assert.match((action.payload as { outcome: string }).outcome, new RegExp(`its 2 stories \\(${children.join(", ")}\\): 2 removed from kanban\\.md`));
      assert.deepEqual(productPlanStatus(events, () => false), { kind: "discarded", unit, stories: 2, description: DESCRIPTION });
      await assert.rejects(discardPlan(f.root, po, tracker, () => false), (e: unknown) => e instanceof PlanDiscardError && e.failure_mode === "control.no_plan", "discarded once");
      const again = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready" });
      assert.equal(again.queued, true, "the same words plan again");
      assert.notEqual(again.unit, unit, "as a unit of their own");
      assert.equal(again.unit, planUnitId(DESCRIPTION, false, 1));
    } finally {
      f.cleanup();
    }
  });

  it("closes a discarded plan's stories in a tracker, and records nothing when the tracker refuses (KT-714)", async () => {
    const f = fixtureRepo(PROJECT);
    try {
      writeFileSync(join(f.root, "kanban.md"), "## Backlog\n\n## Ready\n\n## Done\n");
      git(f.root, "add", "-A");
      git(f.root, "commit", "-q", "-m", "empty board");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready" });
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: planningAgent() });
      const po = { id: "po@example.test", roles: ["product_owner"] } as never;
      const tracker = (kind: string) => ({ kind, kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready", terminalStates: ["Cancelled"], terafactoryRoot: REPO_ROOT });
      await assert.rejects(discardPlan(f.root, po, tracker("unknown-tracker"), () => false), (e: unknown) => e instanceof PlanDiscardError && /did not close .*the plan is not discarded/.test(e.message));
      assert.equal(productPlanStatus(loadFactoryEvents(f.root), () => false).kind, "proposed", "nothing recorded");
      assert.deepEqual(await discardPlan(f.root, po, tracker("none"), () => false), { unit, stories: 2 });
      const action = loadFactoryEvents(f.root).find((e) => e.type === "operator_action" && e.unit_id === unit)!;
      assert.match((action.payload as { outcome: string }).outcome, /moved to Cancelled in none$/);
    } finally {
      f.cleanup();
    }
  });

  it("knows the plan being written, queued or on the line, until its answer is in or it stops (KT-719)", () => {
    const text = (words: string) => planDescription("Sales", words, undefined);
    const queued = [{ identifier: "PLAN-A", description: text("Find who to sell to.") }, { identifier: "PLAN-B", description: text("A prospect tracker for the sales team.") }];
    const ev = (type: string, unit: string, ts: string) => ({ type, unit_id: unit, ts, payload: {} });
    const answeredA = [ev("unit.state_changed", "PLAN-A", "2026-10-29T16:00:00Z"), ev("plan.triaged", "PLAN-A", "2026-10-29T16:01:00Z")];
    const building = () => "building";
    assert.deepEqual(planInProgress(answeredA, queued, () => undefined), { kind: "planning", unit: "PLAN-B", description: "A prospect tracker for the sales team." }, "queued, not yet taken: no start time");
    const takenB = [...answeredA, ev("unit.state_changed", "PLAN-B", "2026-10-29T16:02:00Z")];
    assert.deepEqual(planInProgress(takenB, queued, building), { kind: "planning", unit: "PLAN-B", description: "A prospect tracker for the sales team.", since: "2026-10-29T16:02:00Z" }, "on the line since it was taken");
    assert.equal(planInProgress([...takenB, ev("unit.decomposed", "PLAN-B", "2026-10-29T16:05:00Z")], queued, building), null, "its answer is in");
    assert.equal(planInProgress(takenB, queued, (u) => (u === "PLAN-B" ? "halted" : undefined)), null, "stopped: Needs a person says so, and a description can be sent again");
    assert.equal(planInProgress([ev("unit.state_changed", "PLAN-B", "2026-10-29T15:00:00Z"), ...answeredA], queued, building), null, "an older unit still on the line is not the plan this page waits for");
  });

  it("puts each story under its epic in a tracker, one epic made per title, and starts none", async () => {
    const made: [string, string][] = [];
    const epics: (string | null)[] = [];
    const base = { create: async (c: { ref: string }, parent: string) => (made.push([c.ref, parent]), `ENG-${made.length + 10}`), link: async () => undefined };
    const sink = productPlanSink(base, { epic: async (title) => (epics.push(title), title === "Foundation" ? "ENG-1" : "ENG-2") });
    const p = plan("PLAN-1");
    for (const c of [...p.children, { ...p.children[1], ref: "replace", epic: "Cards" }]) await sink.create(c as never, "PLAN-1");
    assert.deepEqual([epics, made], [["Foundation", "Cards"], [["skeleton", "ENG-1"], ["freeze", "ENG-2"], ["replace", "ENG-2"]]]);
    assert.equal(sink.start, undefined, "the plan's approval starts the skeleton, never the split");
    assert.deepEqual(sink.epics(), [{ title: "Foundation", keys: ["ENG-11"] }, { title: "Cards", keys: ["ENG-12", "ENG-13"] }]);
    assert.deepEqual(epicLineOf("Parent: PLAN-1\nEpic: Cards\nFreeze it."), { key: "PLAN-1:cards", title: "Cards" }, "a kanban card's epic, for the backlog's groups");
  });

  it("is entering work on the floor, checked on the server", async () => {
    const { startFloor } = await import("../floor/helpers.ts");
    const { anyRoleGrants, PERSONAS } = await import("../../cli/src/floor/authz.ts");
    const f = fixtureRepo(PROJECT);
    const asked: string[] = [];
    const floor = await startFloor(f.root, { provider: "local", membership: { source: "static", static: PERSONAS.map((x) => ({ id: x, roles: [x] })) } }, { controls: { tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "CERT", backlogStates: [] }, describeProduct: async (_: unknown, d: string) => (asked.push(d), d.length < 40 ? Promise.reject(new ProductPlanError("too short")) : { unit: "PLAN-1", queued: true }) } as never });
    try {
      for (const persona of PERSONAS) {
        await floor.signIn(persona);
        const r = await floor.call("/api/actions/describe-product", { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${floor.port}` }, body: JSON.stringify({ description: DESCRIPTION }) });
        assert.equal(r.status, anyRoleGrants("enter_work", [persona], {}) ? 202 : 403, `${persona}: ${r.body}`);
      }
      // Discarding a plan changes the backlog: only a role that may send backlog tickets, checked on the server.
      for (const persona of PERSONAS) {
        await floor.signIn(persona);
        const r = await floor.call("/api/actions/discard-plan", { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${floor.port}` }, body: "{}" });
        assert.equal(r.status, anyRoleGrants("target_backlog", [persona], {}) ? 409 : 403, `${persona} discards: ${r.body}`);
      }
      // One plan at a time: while one is queued or written, another is refused and the board says which is being planned.
      await floor.signIn("product_owner");
      const { unit } = startProductPlan(f.root, { product: "Card desk", description: DESCRIPTION, activeState: "Ready" });
      const again = await floor.call("/api/actions/describe-product", { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${floor.port}` }, body: JSON.stringify({ description: DESCRIPTION }) });
      assert.equal(again.status, 409, again.body);
      assert.match(again.body, new RegExp(`${unit} is being planned now`));
      assert.deepEqual(JSON.parse((await floor.call("/api/product/plan")).body), { kind: "planning", unit, description: DESCRIPTION, progress: { step: "waiting", corrections: 0 } }, "with where its writing stands (KT-743)");
      withdraw(f.root, unit);
      assert.equal((await floor.call("/api/actions/describe-product", { method: "POST", headers: { "content-type": "application/json", origin: `http://127.0.0.1:${floor.port}` }, body: JSON.stringify({ description: "An app." }) })).status, 400);
    } finally {
      await floor.close();
      f.cleanup();
    }
  });
});
