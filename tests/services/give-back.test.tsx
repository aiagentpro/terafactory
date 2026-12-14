// give a ticket back. The tracker moves first (kanban.md: the card
// back to Backlog with the reason; a networked tracker: unassigned, moved to
// the first backlog state, commented), the PR is closed with the reason, the
// unit ends superseded after unit.given_back, learn records HALT(given_back),
// and sending the ticket again starts a new run. A tracker that refuses
// changes nothing. Server-side authorization.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { giveBackNow, type GiveBackContext } from "../../cli/src/services/give-back.ts";
import { listBacklog, takeIntoFactory } from "../../cli/src/services/backlog.ts";
import { BacklogError } from "../../cli/src/services/backlog.ts";
import { ControlError, stopUnitNow } from "../../cli/src/services/control.ts";
import { intake, trackerSourceKey } from "../../cli/src/services/intake.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { RecoveryControls, resultText } from "../../floor-client/src/components/Controls.tsx";
import { startFloor } from "../floor/helpers.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

const OP = { id: "op", roles: ["admin" as const, "engineering_lead" as const], provider: "local" as const };
const SCHED = { kind: "system" as const, component: "scheduler" };
const OPERATOR = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true };

function git(root: string, ...args: string[]): void {
  assert.equal(spawnSync("git", ["-c", "user.email=ci@test", "-c", "user.name=CI", ...args], { cwd: root, encoding: "utf8" }).status, 0);
}

const floor = (root: string) => projectFactoryState(loadFactoryEvents(root), { now: new Date() });

/** A kanban project run by the none agent, with DEMO-1 in Ready. */
function kanban(): string {
  const root = mkdtempSync(join(tmpdir(), "tera-give-back-"));
  writeFileSync(join(root, "agentic.config.yaml"), "project:\n  name: t\n  languages: [typescript]\n  default_base: main\n  tracker: none\n  git_host: none\nfactory:\n  harness: none\n");
  writeFileSync(join(root, "WORKFLOW.md"), "---\ntracker:\n  path: kanban.md\n  active_states: [Ready]\n  backlog_states: [Backlog]\n---\nWork on {{ issue.identifier }}.\n");
  writeFileSync(join(root, "kanban.md"), "## Backlog\n\n## Ready\n- [DEMO-1] Build the thing\n");
  writeFileSync(join(root, ".gitignore"), ".terafactory/\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "c0");
  return root;
}

const KANBAN_CTX: GiveBackContext = { tracker: { kind: "kanban", kanbanPath: "kanban.md", backlogStates: ["Backlog"], activeState: "Ready" }, gitHost: "none" };

describe("Give back (KT-209)", () => {
  it("returns the card to Backlog with the reason, ends the unit and its run, learns it, and a second send starts a new run", async () => {
    const root = kanban();
    try {
      const first = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      const runId = first.dispatched[0]!.runId;
      stopUnitNow(root, "DEMO-1", OP, "wrong ticket");
      const given = await giveBackNow(root, OP, "DEMO-1", "  not this sprint\n", KANBAN_CTX);
      assert.deepEqual(given, { unit: "DEMO-1", outcome: "given back to Backlog" });
      assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /## Backlog\n- \[DEMO-1\] Build the thing\n {2}Given back by op on the terafactory floor: not this sprint\n/);
      const state = floor(root);
      assert.equal(state.units["DEMO-1"]!.state, "superseded");
      assert.equal(state.runs[runId]!.status, "terminal");
      const events = loadFactoryEvents(root);
      assert.deepEqual(events.filter((e) => e.type === "unit.given_back").map((e) => e.payload), [{ by: "op", reason: "not this sprint" }]);
      assert.deepEqual(events.filter((e) => e.type === "operator_action" && (e.payload as { action: string }).action === "give_back").map((e) => (e.payload as { outcome: string }).outcome), ["given back to Backlog"]);
      assert.match(readFileSync(join(root, "AGENTS.memory.md"), "utf8"), /Outcome: HALT\(given_back\)/);

      // The floor offers it again, and a person sends it from there.
      const backlog = await listBacklog(root, KANBAN_CTX.tracker);
      assert.deepEqual(backlog.kind === "ok" && backlog.tickets.map((t) => t.key), ["DEMO-1"], "a given-back ticket is in the Backlog again");
      assert.equal(await takeIntoFactory(root, OP, "DEMO-1", KANBAN_CTX.tracker), "DEMO-1");
      const again = await runOnce({ repoRoot: root, terafactoryRoot: REPO_ROOT });
      assert.equal(again.dispatched[0]!.identifier, "DEMO-1");
      assert.notEqual(again.dispatched[0]!.runId, runId, "a new run, the given-back one kept as it ended");
      assert.equal(floor(root).runs[runId]!.status, "terminal");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a unit still at work, and a give-back without a reason", async () => {
    const root = kanban();
    try {
      const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
      run.registry.transitionUnit("DEMO-1", "planned", SCHED);
      await assert.rejects(giveBackNow(root, OP, "DEMO-1", "why", KANBAN_CTX), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.not_halted");
      await assert.rejects(giveBackNow(root, OP, "DEMO-1", "   ", KANBAN_CTX), (e: unknown) => e instanceof ControlError && e.failure_mode === "control.reason_required");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A project on a custom tracker and git host that log each call; REFUSE names an operation answered ok:false. */
function networked(refuse = ""): { root: string; ctx: GiveBackContext; calls: () => string[][]; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "tera-give-back-net-"));
  const log = join(root, "calls.jsonl");
  for (const category of ["tracker", "git"]) {
    mkdirSync(join(root, "adapters", category), { recursive: true });
    const script = join(root, "adapters", category, "custom.sh");
    writeFileSync(script, `#!/usr/bin/env bash
set -euo pipefail
fn="$1"; shift
python3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$fn" "$@" >> ${JSON.stringify(log)}
if [ "$fn" = "${refuse}" ]; then printf '{"ok":false,"reason":"refused"}\\n'; else printf '{"ok":true}\\n'; fi
`);
    chmodSync(script, 0o755);
  }
  const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("custom", "KT-9"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
  run.registry.transitionUnit("KT-9", "planned", SCHED);
  run.registry.transitionUnit("KT-9", "building", SCHED);
  run.registry.recordUnitEvent("KT-9", "unit.pr_opened", { pr_number: 12, pr_url: "https://github.com/acme/app/pull/12" }, SCHED);
  run.registry.recordHalt("KT-9", { code: "attempts_exhausted" }, SCHED);
  const ctx: GiveBackContext = { tracker: { kind: "custom", kanbanPath: "kanban.md", backlogStates: ["To Do"], activeState: "In Progress", assignee: "factory-bot", terafactoryRoot: REPO_ROOT }, gitHost: "custom" };
  return { root, ctx, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("Give back on a networked tracker (KT-209)", () => {
  it("unassigns, moves to the first backlog state and comments, then closes the PR with the reason", async () => {
    const p = networked();
    try {
      const given = await giveBackNow(p.root, OP, "KT-9", "superseded by KT-12", p.ctx);
      assert.equal(given.outcome, "given back to To Do; the reason on the ticket; pull request #12 closed");
      const words = "Given back by op on the terafactory floor: superseded by KT-12 (pull request https://github.com/acme/app/pull/12, branch kept)";
      assert.deepEqual(p.calls(), [["tera_tracker_unassign", "KT-9", "factory-bot"], ["tera_tracker_transition", "KT-9", "To Do"], ["tera_tracker_add_comment", "KT-9", words], ["tera_git_pr_close", "12", words]]);
      assert.equal(floor(p.root).units["KT-9"]!.state, "superseded");
    } finally {
      p.cleanup();
    }
  });

  // ADR-097: GitHub issues have no workflow states, so a project names none, and a give-back still reopens the issue.
  it("returns a GitHub issue to open when no backlog state is named", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-give-back-gh-"));
    try {
      const log = join(root, "gh.log");
      const routes = join(root, "routes.json");
      writeFileSync(log, "");
      writeFileSync(routes, JSON.stringify([{ match: "issue edit", body: "" }, { match: "issue reopen", body: "" }, { match: "issue comment", body: "" }]));
      const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("github", "51"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
      run.registry.transitionUnit("51", "planned", SCHED);
      run.registry.transitionUnit("51", "building", SCHED);
      run.registry.recordHalt("51", { code: "attempts_exhausted" }, SCHED);
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${resolve(import.meta.dirname, "../adapters/fixtures/fake-bin")}:${process.env["PATH"] ?? ""}`, FAKE_LOG: log, FAKE_GH_ROUTES: routes, GH_REPO: "o/r" };
      const given = await giveBackNow(root, OP, "51", "out of scope", { tracker: { kind: "github", kanbanPath: "kanban.md", backlogStates: [], activeState: "open", assignee: "tera-bot", env }, gitHost: "none" });
      assert.match(given.outcome, /^given back to open/);
      assert.ok(readFileSync(log, "utf8").split("\n").some((l) => l.startsWith("issue reopen 51")), readFileSync(log, "utf8"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("changes nothing when the tracker will not take the ticket back", async () => {
    const p = networked("tera_tracker_transition");
    try {
      await assert.rejects(giveBackNow(p.root, OP, "KT-9", "why", p.ctx), (e: unknown) => e instanceof BacklogError && /refused to move KT-9 to To Do: refused; nothing was given back/.test(e.message));
      assert.equal(floor(p.root).units["KT-9"]!.state, "halted");
      assert.equal(p.calls().some((c) => c[0] === "tera_git_pr_close"), false);
    } finally {
      p.cleanup();
    }
  });
});

describe("Give back on the floor (KT-209)", () => {
  it("is offered beside a halted unit's recoveries with its reason, and authorized server-side", async () => {
    const html = renderToString(<RecoveryControls unitId="KT-9" actions={["correct_input"]} haltCode="attempts_exhausted" allowed={OPERATOR} paused={false} />);
    assert.match(html, /aria-label="Why KT-9 is given back"/);
    assert.match(html, />Give back</);
    assert.equal(resultText({ kind: "give-back", unit_id: "KT-9", reason: "x" }, "given_back", ["KT-9"]), "Gave KT-9 back to the backlog. Send it again to start it over.");

    const root = mkdtempSync(join(tmpdir(), "tera-give-back-route-"));
    const run = intake({ consumerRoot: root, sourceKey: trackerSourceKey("kanban", "DEMO-1"), deliveryId: "d", title: "x", relationship: { requester: "op", assignees: [] } });
    run.registry.transitionUnit("DEMO-1", "planned", SCHED);
    const asked: string[] = [];
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      giveBack: async (who, unitId, reason) => { asked.push(`${who.id}:${unitId}:${reason}`); return { unit: unitId, outcome: "given back to Backlog" }; },
    };
    const f = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }, { id: "mgr", roles: ["executive"] }] } }, { controls });
    const post = (body: unknown) => f.call("/api/actions/give-back", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      await f.signIn("mgr");
      assert.equal((await post({ unit_id: "DEMO-1", reason: "x" })).status, 403);
      await f.signIn("op");
      assert.equal((await post({ unit_id: "NOPE-1", reason: "x" })).status, 404);
      const r = await post({ unit_id: "DEMO-1", reason: "not now" });
      assert.deepEqual([r.status, JSON.parse(r.body).outcome], [202, "given_back"]);
      assert.deepEqual(asked, ["op:DEMO-1:not now"]);
    } finally {
      await f.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
