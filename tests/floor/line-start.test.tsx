// on the floor: the shell says whether the line's loop is running
// and when its next pass is; an operator can start the loop, a second start
// is refused, other roles are denied; the header reads "Running on its own"
// while the loop runs and offers Start the line when it does not.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { renderToString } from "preact-render-to-string";

import { linePath } from "../../cli/src/loop/line.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { Header, PolicyNotice } from "../../floor-client/src/components/Shell.tsx";
import { lineLoopText, resultText } from "../../floor-client/src/components/Controls.tsx";
import { boardView, intakeNotice } from "../../floor-client/src/board.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { startFloor } from "./helpers.ts";

const OPERATOR = { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true };

describe("starting the line from the floor", () => {
  it("starts it for an operator, refuses a second start, denies other roles, and the shell reports it", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-floor-"));
    let running = false;
    let ended = 0;
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      startLine: () => {
        if (running) return { ok: false, detail: "the line is already running (pid 4242)" };
        running = true;
        mkdirSync(join(root, ".terafactory", "runtime"), { recursive: true });
        // Like a real spawned loop, the status appears a moment after the process starts.
        setTimeout(() => writeFileSync(linePath(root), JSON.stringify({ schema_version: 1, pid: process.pid, host: hostname(), started_at: "2026-09-26T12:00:00Z", interval_ms: 30000, state: "waiting", next_pass_at: "2026-09-26T12:00:30Z", last_pass: null })), 150);
        return { ok: true, pid: process.pid };
      },
      endLine: () => {
        if (!running) return { ok: false, reason: "not_running", detail: "the line is not running" };
        running = false;
        ended++;
        rmSync(linePath(root), { force: true });
        return { ok: true, pid: process.pid };
      },
    };
    const users = [{ id: "op", roles: ["admin" as const, "engineering_lead" as const] }, { id: "mgr", roles: ["executive" as const] }];
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: users } }, { controls, context: { project: { name: "demo", defaultBranch: "main", trackers: ["kanban.md"] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }), verifyCertificate: async () => ({ valid: false, part: "certificate", reason: "verifier_unavailable" }) } });
    const post = () => floor.call("/api/actions/line", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    try {
      await floor.signIn("mgr");
      assert.equal((await post()).status, 403);
      await floor.signIn("op");
      assert.deepEqual(JSON.parse((await floor.call("/api/shell")).body).line, { running: false, stops: 0 });
      const r = await post();
      assert.equal(r.status, 202);
      assert.equal(JSON.parse(r.body).outcome, "line_started");
      const line = JSON.parse((await floor.call("/api/shell")).body).line;
      assert.deepEqual([line.running, line.state, line.next_pass_at], [true, "waiting", "2026-09-26T12:00:30Z"]);
      const again = await post();
      assert.deepEqual([again.status, JSON.parse(again.body).failure_mode], [409, "line.already_running"]);

      // Stop the line ends the loop even when nothing is in progress, so the header offers Start again.
      const stop = () => floor.call("/api/actions/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "line" }) });
      const stopped = await stop();
      assert.deepEqual([stopped.status, JSON.parse(stopped.body).outcome, JSON.parse(stopped.body).units], [202, "stopped", []]);
      assert.equal(ended, 1, "the loop was told to end");
      assert.deepEqual(JSON.parse((await floor.call("/api/shell")).body).line, { running: false, stops: 0 });
      assert.notEqual((await stop()).status, 202, "nothing left to stop");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the worker fleet as the line (KT-345)", () => {
  it("reports the fleet's line as running on its own, and Start the line only resumes what a person stopped", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-fleet-"));
    const users = [{ id: "op", roles: ["admin" as const, "engineering_lead" as const] }];
    // A platform floor has no loop of its own to start, end or restart: those controls are absent.
    const controls: FloorControls = { deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true }, tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] } };
    const report = { state: "waiting" as const, next_pass_at: "2026-09-26T12:00:30Z", interval_ms: 30_000, last_pass: null };
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: users } }, { controls, context: { project: { name: "demo", defaultBranch: "main", trackers: ["kanban.md"] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }), line: async () => report } });
    try {
      await floor.signIn("op");
      assert.deepEqual(JSON.parse((await floor.call("/api/shell")).body).line, { running: true, ...report, stops: 0 });
      assert.match(renderToString(<Header view={null} theme="dark" onTheme={() => undefined} allowed={OPERATOR} loop={{ running: true, ...report, stops: 0 }} now={Date.parse("2026-09-26T12:00:00Z")} />), /Running on its own/);
      const r = await floor.call("/api/actions/line", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.deepEqual([r.status, JSON.parse(r.body).failure_mode], [409, "line.already_running"], "nothing a person stopped, and no loop to start");
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("new work starts the line (KT-190)", () => {
  it("starts the loop when an operator adds work and none runs, and leaves a running one alone", async () => {
    const root = mkdtempSync(join(tmpdir(), "tera-line-work-"));
    let starts = 0;
    const controls: FloorControls = {
      deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
      tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
      startLine: () => {
        starts++;
        mkdirSync(join(root, ".terafactory", "runtime"), { recursive: true });
        writeFileSync(linePath(root), JSON.stringify({ schema_version: 1, pid: process.pid, host: hostname(), started_at: "2026-09-26T12:00:00Z", interval_ms: 30000, state: "waiting", next_pass_at: null, last_pass: null }));
        return { ok: true, pid: process.pid };
      },
    };
    const floor = await startFloor(root, { provider: "local", membership: { source: "static", static: [{ id: "op", roles: ["admin", "engineering_lead"] }] } }, { controls });
    const add = (title: string) => floor.call("/api/actions/intake", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
    try {
      await floor.signIn("op");
      const first = JSON.parse((await add("Export invoices")).body);
      assert.deepEqual([first.outcome, first.line], ["added", "started"]);
      const second = JSON.parse((await add("Import invoices")).body);
      assert.deepEqual([second.outcome, second.line], ["added", "running"]);
      assert.equal(starts, 1, "a running line is not started again");
      writeFileSync(linePath(root), JSON.stringify({ schema_version: 1, pid: process.pid, host: hostname(), started_at: "2026-09-26T12:00:00Z", interval_ms: 30000, state: "paused", next_pass_at: null, last_pass: null }));
      assert.equal(JSON.parse((await add("Archive invoices")).body).line, "paused", "a line a person paused stays paused");
      assert.equal(starts, 1);
    } finally {
      await floor.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says in words what the drop did to the line", () => {
    assert.equal(resultText({ kind: "intake", title: "x" }, "added", ["DEMO-2"], "started"), "Added DEMO-2. The line picks it up on its next poll. The line has started.");
    assert.equal(intakeNotice({ key: "SHOP-7", ok: true, line: "paused" }, undefined), "SHOP-7 is on the line; the next pass picks it up. The line is stopped: press Start the line to build it.");
    assert.equal(intakeNotice({ key: "SHOP-7", ok: true, line: "running" }, undefined), "SHOP-7 is on the line; the next pass picks it up.");
  });
});

describe("the header and the line's loop", () => {
  const view = boardView(projectFactoryState([], { now: new Date("2026-09-26T12:00:00Z") }));
  const now = Date.parse("2026-09-26T12:00:05Z");

  it("reads Running on its own with the next pass while the loop runs, and offers no start", () => {
    const html = renderToString(<Header view={view} theme="light" onTheme={() => undefined} allowed={OPERATOR} loop={{ running: true, state: "waiting", next_pass_at: "2026-09-26T12:00:30Z", interval_ms: 30000 }} now={now} />);
    assert.match(html, /Running on its own/);
    assert.match(html, /Next pass in 25 s\./);
    assert.doesNotMatch(html, /Start the line/);
  });

  it("reads Needs an agent while the fleet takes nothing for want of one, naming Settings (KT-369)", () => {
    const html = renderToString(<Header view={view} theme="light" onTheme={() => undefined} allowed={OPERATOR} loop={{ running: true, state: "needs_agent", next_pass_at: "2026-09-26T12:00:30Z", interval_ms: 30000 }} now={now} />);
    assert.match(html, /Needs an agent\./);
    assert.match(html, /No agent is chosen, so no ticket is built\. Choose one below; your organization.s saved key is used\./);
    assert.doesNotMatch(html, /Running on its own|Next pass/);
  });

  it("names the model key first when no agent's key is saved, since Settings refuses an agent without one (KT-658)", () => {
    assert.equal(lineLoopText({ running: true, state: "needs_agent", needs_key: true }, now), "No agent is set up, so no ticket is built. Choose the agent and paste its model key below.");
  });

  it("offers Start the line to an operator when no loop runs, and says so in plain words for each state", () => {
    const html = renderToString(<Header view={view} theme="light" onTheme={() => undefined} allowed={OPERATOR} loop={{ running: false }} now={now} />);
    assert.match(html, />Start the line</);
    assert.doesNotMatch(renderToString(<Header view={view} theme="light" onTheme={() => undefined} loop={{ running: false }} now={now} />), /Start the line/, "not offered to a viewer who may not");
    assert.equal(lineLoopText({ running: true, state: "paused" }, now), "The line is stopped; the loop takes no new work until it is resumed.");
    assert.equal(lineLoopText({ running: true, state: "backing_off", next_pass_at: "2026-09-26T12:01:05Z" }, now), "The last pass failed; retrying in 60 s.");
    const failed = { started_at: "2026-09-26T12:00:00Z", finished_at: "2026-09-26T12:00:01Z", dispatched: 0, halted: 0, error: "station builder's harness claude-code needs WORKFLOW.md agent.commands.claude-code (the agent's ACP entry point)" };
    assert.equal(lineLoopText({ running: true, state: "backing_off", next_pass_at: "2026-09-26T12:01:05Z", last_pass: failed, stops: 0 }, now), "The last pass failed: station builder's harness claude-code needs WORKFLOW.md agent.commands.claude-code (the agent's ACP entry point); retrying in 60 s.", "says why, so it can be fixed");
    assert.equal(lineLoopText({ running: false }, now), null);
  });
});

describe("the floor says when setup has proposed checks no one applied yet (KT-757)", () => {
  it("links the Environment page where they are applied, and says what tickets are certified on until then", () => {
    const html = renderToString(<PolicyNotice policy={{ pending: false, trusted: null, checks_proposed: true }} />);
    assert.match(html, /Setup proved this project(?:&#39;|')s install and tests\. <a href="\/environment">Apply its checks on the Environment page<\/a>: until then each ticket is certified on its hidden tests alone\./);
  });
});

describe("the floor says when certification still uses older rules (KT-193)", () => {
  it("links the pull request that carries the change, says how to apply it otherwise, and says nothing when in step", () => {
    const pr = renderToString(<PolicyNotice policy={{ pending: true, trusted: "origin/dev", pull_request: { number: 7, url: "https://github.com/acme/billing/pull/7" } }} />);
    assert.match(pr, /role="status"[^>]*>Policy change waiting: certification still uses the rules on origin\/dev\. Merge <a href="https:\/\/github\.com\/acme\/billing\/pull\/7"[^>]*>pull request #7<\/a> to apply it\./);
    assert.match(renderToString(<PolicyNotice policy={{ pending: true, trusted: "origin/main", how: "push main to origin" }} />), /To apply it: push main to origin\./);
    const red = renderToString(<PolicyNotice policy={{ pending: true, trusted: "origin/dev", pull_request: { number: 1, url: "https://github.com/acme/billing/pull/1" }, failing_on_base: ["python-checks"] }} />);
    assert.match(red, /Your CI fails python-checks on it, and it changes none of your project's code: the default branch already fails that check\. No ticket can be certified until it passes; fix it first, as a ticket of its own\./, "a red default branch is said before any ticket runs (ADR-066 D8)");
    assert.equal(renderToString(<PolicyNotice policy={{ pending: false, trusted: "origin/main" }} />), "");
    // behind the remote and not safe to catch up alone.
    assert.match(renderToString(<PolicyNotice policy={{ pending: false, trusted: "origin/main", needs_pull: "main has 2 commit(s) origin/main does not; git pull in main" }} />), /This checkout&#39;s default branch is behind the remote: main has 2 commit\(s\) origin\/main does not; git pull in main\.|This checkout's default branch is behind the remote/);
  });
});

