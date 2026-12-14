// (ADR-093, ADR-072 D4, W3, W7): the agent asks only when it has no
// way to proceed. Its stop carries a category, every question and what it
// looked at; the unit waits in Needs a person under that category while the
// line goes on with other tickets; one comment puts the questions on the
// ticket; the answer, given on the floor by a role that may say what to
// build, is redacted, goes on the ticket and restarts the unit with the
// answer in its next prompt. a person's reply on the ticket after
// the questions is the same answer, read when the loop polls. Real git, the
// none adapters, scripted agents.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderToString } from "preact-render-to-string";

import { callAdapter } from "../../cli/src/adapters/loader.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { QUESTION_CATEGORIES, QUESTION_CATEGORY_TITLES } from "../../cli/src/loop/question-category.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { answerNow } from "../../cli/src/services/clarify.ts";
import { questionComment } from "../../cli/src/services/ask-on-ticket.ts";
import { takeTicketAnswers } from "../../cli/src/services/ticket-answers.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { andonInbox } from "../../floor-client/src/views.ts";
import { boardView, haltText } from "../../floor-client/src/board.ts";
import { AndonInboxView } from "../../floor-client/src/components/FloorViews.tsx";
import { Board } from "../../floor-client/src/components/Board.tsx";
import { RecoveryControls } from "../../floor-client/src/components/Controls.tsx";
import { parse as parseYaml } from "yaml";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";
import { startFloor } from "../floor/helpers.ts";
import { eventsOf, git } from "../stations/helpers.ts";

const PROJECT = resolve(import.meta.dirname, "../fixtures/loop/certifiable");
const KANBAN = "## Ready\n- [ASK-1] Add the export\n- [ASK-2] Write built.txt\n\n## Done\n";
const STOP = "schema_version: 2\ncategory: requirement_unclear\nreason: The export could be a CSV download or a scheduled email, which build different things.\nquestions:\n  - Is the export a CSV download or a scheduled email?\n  - Which columns does it carry?\nlooked_at:\n  - the ticket\n  - docs/reports.md\n";
const KANBAN_TRACKER = { kind: "kanban", kanbanPath: "kanban.md", backlogStates: [], activeState: "Ready" } as const;
// Built from parts, so no literal in the repository reads as a key to the secret scan.
const SECRET = `sk-${"a1".repeat(12)}`;

/** A builder that stops ASK-1 with questions until its ticket carries an answer, and builds everything else; it keeps each prompt by ticket. */
function builder(): HarnessClient & { readonly prompts: Map<string, string[]> } {
  const none = new NoneHarnessClient();
  const prompts = new Map<string, string[]>();
  const worktrees = new Map<string, string>();
  const turn = (unitId: string, promptPath: string): void => {
    const text = readFileSync(promptPath, "utf8");
    prompts.set(unitId, [...(prompts.get(unitId) ?? []), text]);
    const w = worktrees.get(unitId)!;
    if (unitId === "ASK-1" && !/Answer by/.test(text)) writeFileSync(join(w, "cannot-build.yaml"), STOP);
    else writeFileSync(join(w, "built.txt"), "ok\n");
  };
  return {
    prompts,
    run: async (unitId, w, promptPath, digest) => {
      worktrees.set(unitId, w);
      turn(unitId, promptPath);
      return none.run(unitId, w, promptPath, digest);
    },
    resume: async (id, promptPath) => {
      const unitId = [...worktrees.keys()].find((u) => id.includes(u)) ?? "ASK-1";
      turn(unitId, promptPath);
      return none.resume(id, promptPath);
    },
    stop: (id) => none.stop(id),
    events: (id) => none.events(id),
  };
}

function project(): ReturnType<typeof fixtureRepo> {
  const f = fixtureRepo(PROJECT);
  writeFileSync(join(f.root, "kanban.md"), KANBAN);
  writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
  git(f.root, "add", "-A");
  git(f.root, "-c", "user.name=CI", "-c", "user.email=ci@test", "commit", "-qm", "setup");
  return f;
}

const state = (root: string) => projectFactoryState(loadFactoryEvents(root), { now: new Date() });

describe("the agent asks only when it has no way to proceed (KT-477)", () => {
  it("stops one ticket in Needs a person under its category while the line builds the other, and the answer restarts it with nothing else to press", async () => {
    const f = project();
    try {
      const agent = builder();
      const first = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const byId = new Map(first.dispatched.map((d) => [d.identifier, d]));
      // AC3: the factory never waits: the other ticket is built and certified in the same pass.
      const asked = byId.get("ASK-1")!;
      assert.equal(asked.kind === "halted" && asked.reason, "ticket_not_buildable");
      const other = byId.get("ASK-2")!;
      assert.equal(other.kind === "verifying" && other.certification.kind === "decided" && other.certification.verdict, "CERTIFIED");

      // Needs a person: the answer kind, titled by its category, with every question.
      const view = state(f.root);
      const [item] = andonInbox(view);
      assert.deepEqual([item!.unitId, item!.kind, item!.cause], ["ASK-1", "answer", "Needs an answer: The ticket can be read in ways that build different things"]);
      assert.deepEqual(item!.question?.questions, ["Is the export a CSV download or a scheduled email?", "Which columns does it carry?"]);
      assert.deepEqual(andonInbox(view, "oldest", "requirement_unclear").map((i) => i.unitId), ["ASK-1"]);
      assert.deepEqual(andonInbox(view, "oldest", "decision_needed"), []);

      // One comment on the ticket through the tracker adapter, its title first.
      const comments = join(f.root, ".terafactory", "artifacts", "tracker", "comments", "ASK-1");
      const posted = readdirSync(comments);
      assert.equal(posted.length, 1);
      const comment = readFileSync(join(comments, posted[0]!), "utf8");
      assert.equal(comment.split("\n")[0], "Needs an answer: The ticket can be read in ways that build different things");
      assert.match(comment, /1\. Is the export a CSV download or a scheduled email\?\n2\. Which columns does it carry\?/);
      assert.equal(existsSync(join(f.root, ".terafactory", "artifacts", "tracker", "comments", "ASK-2")), false);

      // The answer on the floor: a role that may not say what to build is refused server-side; the Product Owner's answer is taken, redacted.
      const answers: string[] = [];
      const controls: FloorControls = {
        deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
        tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "ASK", backlogStates: [] },
        answer: async (who, unitId, text) => {
          answers.push(unitId);
          return answerNow(f.root, who, unitId, text, KANBAN_TRACKER);
        },
      };
      const floor = await startFloor(f.root, { provider: "local", membership: { source: "static", static: [{ id: "po", roles: ["product_owner"] }, { id: "eng", roles: ["engineer"] }] } }, { controls });
      const post = (body: unknown) => floor.call("/api/actions/answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      try {
        await floor.signIn("eng");
        const denied = await post({ unit_id: "ASK-1", text: "CSV" });
        assert.deepEqual([denied.status, JSON.parse(denied.body).failure_mode], [403, "authz.denied"]);
        assert.deepEqual(answers, [], "nothing reached the service");
        await floor.signIn("po");
        const done = await post({ unit_id: "ASK-1", text: `A CSV download, columns date and amount; the feed key is ${SECRET}` });
        assert.deepEqual([done.status, JSON.parse(done.body).outcome], [202, "replanned"]);
        const again = await post({ unit_id: "ASK-1", text: "and totals" });
        assert.deepEqual([again.status, JSON.parse(again.body).failure_mode], [409, "control.nothing_to_do"], "a unit already answered waits for no answer");
      } finally {
        await floor.close();
      }
      const card = readFileSync(join(f.root, "kanban.md"), "utf8");
      assert.match(card, /- \[ASK-1\] Add the export\n {2}Answer by po on the terafactory floor to "Is the export a CSV download or a scheduled email\? \/ Which columns does it carry\?": A CSV download, columns date and amount; the feed key is \[REDACTED\]\n/);
      assert.equal(JSON.stringify(loadFactoryEvents(f.root)).includes(SECRET), false, "the secret is in no event");
      const clarified = loadFactoryEvents(f.root).find((e) => e.type === "intake.clarified")!.payload as { by: string; questions: string[] };
      assert.deepEqual([clarified.by, clarified.questions.length], ["po", 2]);
      assert.equal(state(f.root).units["ASK-1"]!.state, "planned");

      // The next pass takes it up by itself, with the answer in its prompt; its attempts keep counting (ADR-042).
      const second = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const resumed = second.dispatched.find((d) => d.identifier === "ASK-1")!;
      assert.equal(resumed.kind === "verifying" && resumed.certification.kind === "decided" && resumed.certification.verdict, "CERTIFIED");
      const prompts = agent.prompts.get("ASK-1")!;
      assert.equal(prompts.length, 2);
      assert.match(prompts[1]!, /Answer by po on the terafactory floor to "Is the export a CSV download or a scheduled email\? \/ Which columns does it carry\?": A CSV download, columns date and amount; the feed key is \[REDACTED\]/);
      assert.doesNotMatch(prompts[0]!, /Answer by/);
      assert.equal(state(f.root).units["ASK-1"]!.attempts?.length, 2);
      assert.deepEqual(agent.prompts.get("ASK-2")?.length, 1, "the other ticket is not built again");
      assert.equal(eventsOf(f.root).filter((e) => e.type === "operator_action" && (e.payload as { action?: string }).action === "answer").length, 1);
    } finally {
      f.cleanup();
    }
  });

  it("takes a person's reply on the ticket after the questions as the answer and restarts the unit within one poll; earlier comments, the factory's own and a second reply are never taken (KT-482)", async () => {
    const f = project();
    const comment = async (text: string, author?: string) => {
      const r = await callAdapter({ category: "tracker", impl: "none", fn: "tera_tracker_add_comment", args: author ? ["ASK-1", text, author] : ["ASK-1", text], repoRoot: f.root, terafactoryRoot: REPO_ROOT });
      assert.equal((r.parsed as { ok?: boolean }).ok, true);
    };
    try {
      // A person's comment from before the questions is never their answer.
      await comment("I may want this by Friday.", "sam");
      const agent = builder();
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.equal(state(f.root).units["ASK-1"]!.state, "halted");
      const asked = loadFactoryEvents(f.root).find((e) => e.type === "intake.asked")!.payload as { ticket: string; comment_id: string; author: string; created_at: string };
      assert.deepEqual([asked.ticket, asked.comment_id, asked.author], ["ASK-1", "2", "terafactory"], "the question comment as posted, after the earlier one");
      assert.match(asked.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

      // AC2: the factory's own comment after the question is not an answer; nothing changes this poll.
      await comment("terafactory status: still waiting");
      const quiet = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.equal(quiet.dispatched.some((d) => d.identifier === "ASK-1" && d.kind !== "skipped"), false);
      assert.equal(state(f.root).units["ASK-1"]!.state, "halted");
      assert.equal(agent.prompts.get("ASK-1")!.length, 1);

      // AC1: the person's reply restarts the unit within one poll, redacted, with the reply in its prompt.
      await comment(`A CSV download,\ncolumns date and amount; the feed key is ${SECRET}`, "sam");
      const answered = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      const resumed = answered.dispatched.find((d) => d.identifier === "ASK-1")!;
      assert.equal(resumed.kind === "verifying" && resumed.certification.kind === "decided" && resumed.certification.verdict, "CERTIFIED");
      const prompts = agent.prompts.get("ASK-1")!;
      assert.equal(prompts.length, 2);
      assert.match(prompts[1]!, /Answer by sam on the ticket to "Is the export a CSV download or a scheduled email\? \/ Which columns does it carry\?": A CSV download, columns date and amount; the feed key is \[REDACTED\]/);
      assert.doesNotMatch(prompts[1]!, /by Friday/, "the earlier comment is not the answer");
      assert.equal(JSON.stringify(loadFactoryEvents(f.root)).includes(SECRET), false, "the secret is in no event");
      const clarified = loadFactoryEvents(f.root).filter((e) => e.type === "intake.clarified");
      assert.equal(clarified.length, 1);
      assert.deepEqual(clarified[0]!.actor, { kind: "operator", id: "sam" });
      const payload = clarified[0]!.payload as { by: string; via: string; comment_id: string; questions: string[] };
      assert.deepEqual([payload.by, payload.via, payload.comment_id, payload.questions.length], ["sam", "tracker", "4", 2]);
      const audit = eventsOf(f.root).filter((e) => e.type === "operator_action" && (e.payload as { action?: string }).action === "answer");
      assert.equal(audit.length, 1);
      assert.match((audit[0]!.payload as { outcome: string }).outcome, /in a reply on the kanban ticket; replanned/);
      assert.equal(state(f.root).units["ASK-1"]!.attempts?.length, 2, "attempts keep counting (ADR-042)");

      // AC2: a second reply after the restart changes nothing.
      await comment("Also add totals.", "sam");
      const after = await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: agent });
      assert.equal(after.dispatched.some((d) => d.identifier === "ASK-1" && d.kind !== "skipped"), false);
      assert.equal(agent.prompts.get("ASK-1")!.length, 2);
      assert.equal(loadFactoryEvents(f.root).filter((e) => e.type === "intake.clarified").length, 1);
      assert.doesNotMatch(readFileSync(join(f.root, "kanban.md"), "utf8"), /totals/);
    } finally {
      f.cleanup();
    }
  });

  it("leaves the unit waiting and says why when the tracker cannot list the ticket's comments (KT-482)", async () => {
    const f = project();
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder() });
      mkdirSync(join(f.root, "adapters", "tracker"), { recursive: true });
      writeFileSync(join(f.root, "adapters", "tracker", "custom.sh"), "#!/usr/bin/env bash\nset -euo pipefail\ntera_tracker_list_comments() { printf '{\"ok\":false,\"reason\":\"not_configured\",\"operation\":\"list_comments\"}\\n'; }\n\"$@\"\n");
      const taken = await takeTicketAnswers({ consumerRoot: f.root, trackerImpl: "custom", tracker: KANBAN_TRACKER, terafactoryRoot: REPO_ROOT });
      assert.deepEqual(taken.answered, []);
      assert.deepEqual(taken.errors.map((e) => e.identifier), ["ASK-1"], "only the unit waiting for an answer is read");
      assert.match(taken.errors[0]!.message, /the replies on ASK-1 were not read: .*not_configured/);
      assert.equal(state(f.root).units["ASK-1"]!.state, "halted");
    } finally {
      f.cleanup();
    }
  });

  it("refuses an empty answer, and an answer for a unit whose stop asked nothing", async () => {
    const f = project();
    try {
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT, harness: builder() });
      const po = { id: "po", roles: ["product_owner" as const], provider: "local" as const };
      await assert.rejects(answerNow(f.root, po, "ASK-1", "   ", KANBAN_TRACKER), (e: unknown) => (e as { failure_mode?: string }).failure_mode === "control.reason_required");
      await assert.rejects(answerNow(f.root, po, "ASK-2", "yes", KANBAN_TRACKER), (e: unknown) => (e as { failure_mode?: string }).failure_mode === "control.nothing_to_do");
      assert.equal(state(f.root).units["ASK-1"]!.state, "halted", "nothing changed");
    } finally {
      f.cleanup();
    }
  });
});

describe("the question on the floor and the ticket (KT-477)", () => {
  const halted = {
    run_id: "r1", state: "halted", station: "Building",
    halt: { halt_code: "ticket_not_buildable", gate: null, loop_count: 1, recovery_actions: ["correct_input"], at: "2026-10-12T10:00:00Z", question: { category: "decision_needed", questions: ["Which plan gets the feature?"], looked_at: ["the ticket", "docs/plans.md"] } },
  };
  const view: FactoryState = {
    ...projectFactoryState([], { now: new Date("2026-10-12T12:00:00.000Z") }),
    runs: { r1: { source: "tracker:kanban:ASK-9", title: "Gate the feature by plan", started_at: "2026-10-12T09:00:00.000Z" } as FactoryState["runs"][string] },
    units: { "ASK-9": halted as FactoryState["units"][string] },
  };
  const allowed = { stop_unit: false, stop_line: false, recover: true, add_work: true };

  it("titles each category in the vocabulary's words, one title per category", async () => {
    const vocabulary = parseYaml(readFileSync(join(REPO_ROOT, "factory", "schema", "contracts", "vocabulary.schema.yaml"), "utf8")) as { $defs: { question_category: { oneOf: { const: string; description: string }[] } } };
    assert.deepEqual(vocabulary.$defs.question_category.oneOf.map((o) => [o.const, o.description]), QUESTION_CATEGORIES.map((c) => [c, QUESTION_CATEGORY_TITLES[c]]));
  });

  it("says Needs an answer with the title on the board card and in the inbox, with the questions and an answer box for who may answer", () => {
    assert.equal(haltText(halted.halt as never), "Needs an answer: A product or design choice only the owner can make");
    const board = renderToString(<Board view={boardView(view)} allowed={allowed} />);
    assert.match(board, /Needs an answer: A product or design choice only the owner can make/);
    assert.match(board, />Answer →</);
    assert.doesNotMatch(board, />Correct input</, "no one-click recovery: the answer is typed");
    const inbox = renderToString(<AndonInboxView state={view} allowed={allowed} />);
    assert.match(inbox, /pill--wait">Needs an answer</);
    assert.match(inbox, /<li>Which plan gets the feature\?<\/li>/);
    assert.match(inbox, /aria-label="Answer ASK-9's questions"/);
    assert.doesNotMatch(renderToString(<AndonInboxView state={view} allowed={{ ...allowed, add_work: false }} />), /Answer ASK-9/);
    assert.match(renderToString(<AndonInboxView state={view} initialFilter="decision_needed" />), /ASK-9/);
    assert.match(renderToString(<AndonInboxView state={view} initialFilter="access_needed" />), /Nothing matches this filter/);
    const controls = renderToString(<RecoveryControls unitId="ASK-9" actions={["correct_input"]} haltCode="ticket_not_buildable" allowed={allowed} paused={false} questions={["Which plan gets the feature?"]} />);
    assert.match(controls, />Answer</);
    assert.doesNotMatch(controls, /Clarify ticket/);
  });

  it("puts the title first in the tracker comment, then the questions, what was looked at and how to answer (a reply here, or the floor), redacted", () => {
    const text = questionComment("ASK-9", { category: "access_needed", questions: [`Use the key ${SECRET}?`], looked_at: ["the ticket"] }, "https://floor.example/units/ASK-9");
    assert.equal(text.split("\n")[0], "Needs an answer: The work needs access the project does not give");
    assert.match(text, /1\. Use the key \[REDACTED\]\?/);
    assert.match(text, /The agent looked at: the ticket/);
    assert.match(text, /^Reply on this ticket to answer; the ticket restarts by itself\. Or answer on the floor: https:\/\/floor\.example\/units\/ASK-9$/m, "a reply on the ticket answers (KT-482), the floor link is the alternative");
    assert.match(questionComment("ASK-9", { category: "access_needed", questions: ["q?"], looked_at: ["the ticket"] }), /Reply on this ticket to answer.*Or answer on the floor, under Needs a person\.$/, "with no floor URL the floor is still named");
  });
});
