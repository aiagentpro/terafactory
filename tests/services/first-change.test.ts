// ADR-110: a project's first change, held because no check existed yet, in a
// project with no git host. Its halt says so (first_change), and its
// Engineering Lead merges it on the floor: the default branch moves to the
// change, the unit ends superseded after unit.merged (never certified), the
// ticket is done and the outcome learned. Anything else is refused, as is a
// project whose pull requests are merged on its git host. Real git, kanban.md,
// the none adapters and a scripted agent, through runOnce.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { NoneHarnessClient } from "../../cli/src/harness/none-client.ts";
import type { HarnessClient } from "../../cli/src/harness/harness-client.ts";
import { heldAsFirstChange, mergeFirstChange } from "../../cli/src/services/first-change.ts";
import { ControlError } from "../../cli/src/services/control.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import type { Identity } from "../../cli/src/floor/auth.ts";
import { buildHistory } from "../../cli/src/floor/history.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const LEAD = { id: "lead@acme.test", roles: ["engineering_lead"] } as unknown as Identity;
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd, encoding: "utf8" }).stdout.trim();
const TRACKER = { kind: "kanban", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready", terminalStates: ["Done"] };

/** A project with no checks, its first ticket ready, and an agent that writes an app; with `code`, the base already has some. */
async function firstChangeHeld(code = false): Promise<{ root: string; unit: string }> {
  const root = mkdtempSync(join(tmpdir(), "tera-first-merge-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [python]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n  terminal_states: [Done]\n---\nWork on {{ issue.identifier }}.\n");
  writeFileSync(join(root, "kanban.md"), "## Ready\n- [NEW-1] Walking skeleton\n\n## Done\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
  if (code) writeFileSync(join(root, "main.py"), "print('hello')\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c0");
  const none = new NoneHarnessClient();
  const builds: HarnessClient = { run: async (u, w, p, d) => { writeFileSync(join(w, "app.py"), "print('todo')\n"); return none.run(u, w, p, d); }, resume: (i, p) => none.resume(i, p), stop: (i) => none.stop(i), events: (i) => none.events(i) };
  const { dispatched } = await runOnce({ repoRoot: root, terafactoryRoot: ROOT, harness: builds });
  return { root, unit: dispatched[0]!.identifier };
}

describe("merging a project's first change (ADR-110)", () => {
  it("holds it as a first change, and merges it on the record, never certified", async () => {
    const { root, unit } = await firstChangeHeld();
    try {
      const held = projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[unit]!;
      assert.deepEqual([held.state, held.halt?.halt_code, held.halt?.first_change], ["halted", "not_certified", true]);
      assert.equal(heldAsFirstChange(root, unit), true);
      const before = git(root, "rev-parse", "main");
      const merged = mergeFirstChange(root, LEAD, unit, { gitHost: "none", defaultBase: "main", tracker: TRACKER });
      assert.equal(git(root, "rev-parse", "main"), merged.commit);
      assert.notEqual(merged.commit, before);
      assert.equal(git(root, "show", "main:app.py"), "print('todo')", "the change is on the default branch");
      const events = loadFactoryEvents(root).filter((e) => e.unit_id === unit);
      const record = events.find((e) => e.type === "unit.merged")!;
      assert.deepEqual(record.payload, { merged_by: LEAD.id, merge_commit: merged.commit, certified: false, verdict: (events.find((e) => e.type === "certify.decided")!.payload as { verdict: string }).verdict });
      assert.equal(projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[unit]!.state, "superseded", "never read as certified");
      assert.ok(events.some((e) => e.type === "learn.delta_written"), "the learn step ran on this terminal outcome");
      assert.ok(loadFactoryEvents(root).some((e) => e.type === "operator_action" && (e.payload as { action: string }).action === "merge_first_change"), "audited");
      assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Done\n[\s\S]*\[NEW-1\]/, "its ticket is done");
      // Not "held": nothing could certify it, and a person merged it (QA, 2026-10-28).
      const state = projectFactoryState(loadFactoryEvents(root), { now: new Date() });
      assert.equal(state.autonomy?.held_today, 0, "the policy gate does not count a first change as held");
      const kept = buildHistory({ consumerRoot: root, events: loadFactoryEvents(root), state, roles: ["engineering_lead"], subjectOf: () => ({}), now: new Date() }).records.find((x) => x.unit_id === unit)!;
      assert.deepEqual([kept.state, kept.merged_by], ["first_change", LEAD.id]);
      assert.throws(() => mergeFirstChange(root, LEAD, unit, { gitHost: "none", defaultBase: "main", tracker: TRACKER }), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.not_first_change", "merged once");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("holds a later change for review on a project with code, and merges it without a certificate on the record (ADR-112)", async () => {
    const { root, unit } = await firstChangeHeld(true);
    try {
      const held = projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[unit]!;
      assert.deepEqual([held.state, held.halt?.halt_code, held.halt?.first_change ?? false, held.halt?.merge_here], ["halted", "not_certified", false, true]);
      const merged = mergeFirstChange(root, LEAD, unit, { gitHost: "none", defaultBase: "main", tracker: TRACKER });
      assert.equal(git(root, "rev-parse", "main"), merged.commit);
      assert.equal(projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[unit]!.state, "superseded", "never read as certified");
      assert.ok(loadFactoryEvents(root).some((e) => e.type === "operator_action" && (e.payload as { action: string }).action === "merge_without_certificate"), "audited as a merge without a certificate");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a project with a git host, and a default branch that moved since the change was built", async () => {
    const { root, unit } = await firstChangeHeld();
    try {
      assert.throws(() => mergeFirstChange(root, LEAD, unit, { gitHost: "github", defaultBase: "main", tracker: TRACKER }), /pull request is on github: review and merge it there/);
      writeFileSync(join(root, "README.md"), "# t\n");
      git(root, "add", "README.md");
      git(root, "commit", "-qm", "someone else's commit");
      assert.throws(() => mergeFirstChange(root, LEAD, unit, { gitHost: "none", defaultBase: "main", tracker: TRACKER }), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.base_moved");
      assert.equal(projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[unit]!.state, "halted", "nothing changed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is merged through the floor only by whoever sets policy, and starts the environment proof", async () => {
    const { root, unit } = await firstChangeHeld();
    const { startFloor } = await import("../floor/helpers.ts");
    const merged: string[] = [];
    const proofs: string[] = [];
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "lead", roles: ["engineering_lead"] }, { id: "eng", roles: ["engineer"] }] } }, {
      controls: { tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "NEW", backlogStates: [] }, mergeFirstChange: async (_who: unknown, id: string) => (merged.push(id), { unit: id, commit: "abc1234" }) } as never,
      settings: { describe: async () => { throw new Error("not used"); }, save: async () => { throw new Error("not used"); }, bootstrap: { start: async (_w: boolean, who: { id: string }) => (proofs.push(who.id), { started: true }) } } as never,
    });
    const post = () => floor.call("/api/actions/merge-first-change", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unit_id: unit }) });
    try {
      await floor.signIn("eng");
      assert.equal((await post()).status, 403);
      assert.deepEqual(merged, [], "refused before anything is merged");
      await floor.signIn("lead");
      const ok = await post();
      assert.equal(ok.status, 202, ok.body);
      assert.deepEqual([JSON.parse(ok.body).outcome, JSON.parse(ok.body).proof_started, merged, proofs], ["merged", true, [unit], ["lead"]]);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is never called failed on its page: one step, its merge, and no recoveries that do not apply (ADR-112)", async () => {
    const { renderToString } = await import("preact-render-to-string");
    const { h } = await import("preact");
    const { UnitPage } = await import("../../floor-client/src/components/UnitPage.tsx");
    const unit = { run_id: "r1", state: "halted", station: "Testing", halt: { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["correct_input", "change_policy", "repair_environment"], first_change: true } };
    const sections = Object.fromEntries(["report", "spec", "gates", "inspection", "timeline", "transcript", "instructions", "diff", "evidence", "halt_log", "plan", "memory"].map((x) => [x, { status: "not_recorded" }]));
    const allowed = { stop_unit: true, stop_line: true, recover: true, add_work: true, configure: true };
    const html = renderToString(h(UnitPage, { detail: { schema_version: 1, unit_id: "WEB-1", run_id: "r1", source: null, unit, sections } as never, allowed: allowed as never }));
    assert.match(html, /Waiting for you to merge/);
    assert.doesNotMatch(html, /Stopped in Testing|Recovery: |failed|Correct input|Change policy|Repair environment|Clarify ticket/);
    assert.match(html, />Merge the first change</);
    assert.match(html, />Give back</, "it can still be given back");
    assert.match(html, />Check again</, "checked again once its checks can run");
  });

  it("shows a later change held with no git host as held for review: check again, send back, or merge without a certificate", async () => {
    const { renderToString } = await import("preact-render-to-string");
    const { h } = await import("preact");
    const { UnitPage } = await import("../../floor-client/src/components/UnitPage.tsx");
    const unit = { run_id: "r1", state: "halted", station: "Testing", halt: { halt_code: "not_certified", gate: null, loop_count: 0, recovery_actions: ["correct_input", "repair_environment"], merge_here: true } };
    const sections = Object.fromEntries(["report", "spec", "gates", "inspection", "timeline", "transcript", "instructions", "diff", "evidence", "halt_log", "plan", "memory"].map((x) => [x, { status: "not_recorded" }]));
    const allowed = { stop_unit: true, stop_line: true, recover: true, add_work: true, configure: true };
    const html = renderToString(h(UnitPage, { detail: { schema_version: 1, unit_id: "WEB-2", run_id: "r1", source: null, unit, sections } as never, allowed: allowed as never }));
    assert.match(html, /Held for your review/);
    assert.match(html, />Merge without a certificate</);
    assert.match(html, />Check again</);
    assert.doesNotMatch(html, /Merge the first change|Stopped in Testing/);
  });
});
