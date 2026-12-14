// through the loop: a real (fake Codex) run records the builder's
// plan as agent.plan_updated for its attempt; the card's progress counts the
// running attempt's plan only; the Plan tab shows each station's plan to
// transcript readers, audited, and the inspector's code never.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { renderToString } from "preact-render-to-string";

import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { buildUnitDetail, withoutCode } from "../../cli/src/floor/unit-detail.ts";
import { boardView } from "../../floor-client/src/board.ts";
import { Card } from "../../floor-client/src/components/Board.tsx";
import { UnitPage } from "../../floor-client/src/components/UnitPage.tsx";
import { planLine } from "../../cli/src/harness/plan.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const FAKE_CODEX = resolve(import.meta.dirname, "../harness/fake-codex-app-server.mjs");
const NOW = new Date("2026-09-28T12:00:00Z");

describe("the builder's plan through the loop (KT-177)", () => {
  it("records each plan the builder reports as agent.plan_updated on its attempt", async () => {
    const f = fixtureRepo(resolve(import.meta.dirname, "../fixtures/loop/certifiable"));
    try {
      mkdirSync(join(f.root, ".tera-it"), { recursive: true });
      copyFileSync(FAKE_CODEX, join(f.root, ".tera-it", "agent.mjs"));
      writeFileSync(join(f.root, "kanban.md"), "## Ready\n- [CERT-1] SHOW_PLAN WRITE_BUILT build it\n\n## Done\n");
      writeFileSync(join(f.root, ".gitignore"), ".terafactory/\n");
      const config = join(f.root, "agentic.config.yaml");
      writeFileSync(config, readFileSync(config, "utf8").replace("  harness: none\n", "  harness: codex\n"));
      const workflow = join(f.root, "WORKFLOW.md");
      writeFileSync(workflow, readFileSync(workflow, "utf8").replace("tracker:\n", "agent:\n  commands:\n    codex: node .tera-it/agent.mjs\ntracker:\n"));
      spawnSync("git", ["add", "-A"], { cwd: f.root });
      spawnSync("git", ["commit", "-qm", "setup"], { cwd: f.root });
      await runOnce({ repoRoot: f.root, terafactoryRoot: REPO_ROOT });
      const runs = join(f.root, ".terafactory", "runtime", "runs");
      const events = readEventLog(join(runs, readdirSync(runs)[0]!, "events.jsonl")).filter((e) => e.type === "agent.plan_updated");
      assert.equal(events.length, 2);
      const payloads = events.map((e) => e.payload as { station: string; entries: { status: string }[] });
      assert.deepEqual([events[0]!.attempt_no, payloads[0]!.station, payloads[1]!.entries.map((e) => e.status)], [1, "builder", ["completed", "completed", "in_progress"]]);
    } finally {
      f.cleanup();
    }
  });

  it("the card counts the running attempt's plan, and drops it once another attempt starts", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-plan-rm-"));
    try {
      const runs = join(root, ".terafactory", "runtime", "runs");
      mkdirSync(runs, { recursive: true });
      const scheduler = { kind: "system" as const, component: "scheduler" };
      const agent = { kind: "harness" as const, component: "codex" };
      const registry = RunRegistry.create(join(runs, "R1"), "none:R1", scheduler, undefined, { runId: "R1" });
      registry.transitionUnit("U1", "planned", scheduler);
      registry.transitionUnit("U1", "building", scheduler);
      registry.recordUnitEvent("U1", "attempt.started", { attempt_no: 1, station: "builder" }, agent);
      registry.recordUnitEvent("U1", "agent.plan_updated", { station: "builder", entries: [{ step: "a", status: "completed" }, { step: "b", status: "in_progress" }, { step: "c", status: "pending" }] }, agent, 1);
      const during = projectFactoryState(loadFactoryEvents(root), { now: NOW });
      assert.deepEqual(during.units["U1"]!.plan_progress, { done: 1, total: 3 });
      const card = boardView(during).columns.find((c) => c.station === "Building")!.cards[0]!;
      assert.match(renderToString(<Card card={card} />), /1 of 3 steps/);
      registry.recordAttempt("U1", { exitCode: 1, terminalState: "failed" }, agent);
      registry.recordUnitEvent("U1", "attempt.started", { attempt_no: 2, station: "builder" }, agent);
      assert.equal(projectFactoryState(loadFactoryEvents(root), { now: NOW }).units["U1"]!.plan_progress, undefined, "attempt 1's plan says nothing about attempt 2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the Plan tab shows the builder's and inspector's plans to transcript readers, audited; never the inspector's code", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-plan-ud-"));
    try {
      const runs = join(root, ".terafactory", "runtime", "runs");
      mkdirSync(runs, { recursive: true });
      const scheduler = { kind: "system" as const, component: "scheduler" };
      const registry = RunRegistry.create(join(runs, "R2"), "none:R2", scheduler, undefined, { runId: "R2" });
      registry.transitionUnit("U2", "planned", scheduler);
      const attempt = join(runs, "R2", "attempts", "U2", "1");
      mkdirSync(attempt, { recursive: true });
      writeFileSync(join(attempt, "transcript"), [planLine([{ step: "Read", status: "in_progress" }]), "[agent] ok", planLine([{ step: "Read", status: "completed" }, { step: "Fix", status: "pending" }])].join("\n") + "\n");
      const inspection = join(runs, "R2", "inspection", "U2");
      mkdirSync(inspection, { recursive: true });
      writeFileSync(join(inspection, "transcript"), [planLine([{ step: "Write holdout tests", status: "completed" }]), "[agent] I wrote:", "```ts", "expect(parse('')).toBe(null)", "```", "[file-change] holdout/parse.test.ts"].join("\n") + "\n");
      const state = projectFactoryState(loadFactoryEvents(root), { now: NOW });
      const audited: string[] = [];
      const opts = (roles: ("engineering_lead" | "stakeholder")[]) => ({ consumerRoot: root, state, roles, subject: { own: true }, audit: (c: string) => audited.push(c) });
      const detail = buildUnitDetail("U2", opts(["engineering_lead"]))!;
      assert.equal(detail.sections.plan.status, "available");
      assert.deepEqual(detail.sections.plan.plans!.map((p) => [p.role, p.attempt_no, p.entries.length]), [["builder", 1, 2], ["inspector", undefined, 1]]);
      assert.ok(audited.includes("transcript"), "the plan read is audited like the transcript");
      const inspectorLines = detail.sections.transcript.inspector!.lines.join("\n");
      assert.doesNotMatch(inspectorLines, /expect\(parse/);
      assert.match(inspectorLines, /code withheld[\s\S]*holdout\/parse\.test\.ts/);
      const page = renderToString(<UnitPage detail={detail} initialTab="plan" />);
      assert.match(page, /Builder, attempt 1: 1 of 2 steps done/);
      assert.match(page, /Inspector \(inspector\): 1 of 1 steps done/);
      assert.match(page, /Shown, never approved/);
      assert.doesNotMatch(page, /<button[^>]*>[^<]*approve/i, "no approve control: plans are shown, never approved (G.1)");
      assert.equal(buildUnitDetail("U2", opts(["stakeholder"]))!.sections.plan.status, "withheld");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("withholds every fenced block, open or closed, and keeps the text around it", () => {
    assert.deepEqual(withoutCode(["before ```js", "secret()", "``` after", "plain", "```", "unclosed"]), ["before", "[code withheld: the inspector's tests stay hidden]", "plain", "[code withheld: the inspector's tests stay hidden]"]);
  });
});
