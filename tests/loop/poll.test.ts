// W3-CORE-003. Symphony SPEC.md §8 (Polling, Scheduling, and
// Reconciliation).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { PollLoop, selectDispatchable, sortByDispatchPriority, isRoutable } from "../../cli/src/loop/poll.ts";
import type { TrackerConfig, AgentConfig, ReconcileReason } from "../../cli/src/loop/poll.ts";
import type { Issue } from "../../cli/src/loop/workflow.ts";
import type { TrackerAdapter } from "../../cli/src/loop/tracker.ts";

function issue(overrides: Partial<Issue>): Issue {
  return {
    id: "1",
    native_ref: null,
    identifier: "T-1",
    title: "A ticket",
    description: null,
    priority: null,
    state: "ready",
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

const TRACKER: TrackerConfig = { active_states: ["ready"], terminal_states: ["done"], required_labels: [] };
const AGENT: AgentConfig = { max_concurrent_agents: 10 };

class FakeTracker implements TrackerAdapter {
  issuesById = new Map<string, Issue>();
  failByStates = false;
  failByIds = false;

  async fetchIssuesByStates(states: readonly string[]): Promise<Issue[]> {
    if (this.failByStates) throw new Error("tracker_request");
    if (states.length === 0) return [];
    const wanted = new Set(states.map((s) => s.toLowerCase()));
    return [...this.issuesById.values()].filter((i) => wanted.has(i.state.toLowerCase()));
  }

  async fetchIssuesByIds(ids: readonly string[]): Promise<Issue[]> {
    if (this.failByIds) throw new Error("tracker_request");
    if (ids.length === 0) return [];
    return ids.map((id) => this.issuesById.get(id)).filter((i): i is Issue => i !== undefined);
  }
}

describe("selectDispatchable — candidate selection rules (§8.2)", () => {
  it("excludes an issue outside active_states or in terminal_states", () => {
    const selected = selectDispatchable({
      candidates: [issue({ id: "1", state: "backlog" }), issue({ id: "2", state: "done" })],
      running: new Map(), claimed: new Set(), tracker: TRACKER, agent: AGENT,
    });
    assert.deepEqual(selected, []);
  });

  it("excludes a non-dispatchable issue and one missing a required label", () => {
    const tracker: TrackerConfig = { ...TRACKER, required_labels: ["approved"] };
    const selected = selectDispatchable({
      candidates: [issue({ id: "1", dispatchable: false }), issue({ id: "2", labels: [] })],
      running: new Map(), claimed: new Set(), tracker, agent: AGENT,
    });
    assert.deepEqual(selected, []);
  });

  // ADR-097: a ticket with no title was dropped from candidates with nothing said.
  it("keeps an issue with no title: its key names it", () => {
    const selected = selectDispatchable({ candidates: [issue({ id: "1", title: "" })], running: new Map(), claimed: new Set(), tracker: TRACKER, agent: AGENT });
    assert.deepEqual(selected.map((i) => i.id), ["1"]);
  });

  it("excludes an issue already running or already claimed", () => {
    const running = new Map([["1", issue({ id: "1" })]]);
    const claimed = new Set(["2"]);
    const selected = selectDispatchable({
      candidates: [issue({ id: "1" }), issue({ id: "2" }), issue({ id: "3" })],
      running, claimed, tracker: TRACKER, agent: AGENT,
    });
    assert.deepEqual(selected.map((i) => i.id), ["3"]);
  });

  it("respects the global concurrency limit", () => {
    const running = new Map([["existing", issue({ id: "existing" })]]);
    const selected = selectDispatchable({
      candidates: [issue({ id: "1" }), issue({ id: "2" })],
      running, claimed: new Set(), tracker: TRACKER, agent: { max_concurrent_agents: 2 },
    });
    assert.equal(selected.length, 1);
  });

  it("respects a per-state concurrency limit even when global slots remain", () => {
    const agent: AgentConfig = { max_concurrent_agents: 10, max_concurrent_agents_by_state: { ready: 1 } };
    const running = new Map([["existing", issue({ id: "existing", state: "ready" })]]);
    const selected = selectDispatchable({
      candidates: [issue({ id: "1", state: "ready" })],
      running, claimed: new Set(), tracker: TRACKER, agent,
    });
    assert.deepEqual(selected, []);
  });
});

describe("sortByDispatchPriority (§8.2)", () => {
  it("sorts priority 1..4 ascending before everything else", () => {
    const sorted = sortByDispatchPriority([
      issue({ id: "a", priority: 3 }),
      issue({ id: "b", priority: 1 }),
      issue({ id: "c", priority: null }),
      issue({ id: "d", priority: 9 }),
    ]);
    assert.deepEqual(sorted.map((i) => i.id), ["b", "a", "c", "d"]);
  });

  it("breaks ties by created_at oldest-first, then identifier", () => {
    const sorted = sortByDispatchPriority([
      issue({ id: "a", identifier: "T-2", priority: 1, created_at: "2026-01-02T00:00:00Z" }),
      issue({ id: "b", identifier: "T-1", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
      issue({ id: "c", identifier: "T-0", priority: 1, created_at: "2026-01-01T00:00:00Z" }),
    ]);
    assert.deepEqual(sorted.map((i) => i.identifier), ["T-0", "T-1", "T-2"]);
  });
});

describe("isRoutable (§8.2)", () => {
  it("is true only when dispatchable and every required label is present", () => {
    const tracker: TrackerConfig = { ...TRACKER, required_labels: ["ready-for-agent"] };
    assert.equal(isRoutable(issue({ dispatchable: true, labels: ["ready-for-agent"] }), tracker), true);
    assert.equal(isRoutable(issue({ dispatchable: false, labels: ["ready-for-agent"] }), tracker), false);
    assert.equal(isRoutable(issue({ dispatchable: true, labels: [] }), tracker), false);
  });
});

describe("PollLoop — dispatch idempotency and reconciliation (KT-25 ACs)", () => {
  it("does not re-dispatch a ticket that is already running (AC1)", async () => {
    const tracker = new FakeTracker();
    tracker.issuesById.set("1", issue({ id: "1", state: "ready" }));
    const dispatched: string[] = [];
    const loop = new PollLoop(tracker, TRACKER, AGENT, {
      dispatch: (i) => dispatched.push(i.id),
      stop: () => {},
    });

    await loop.tick();
    await loop.tick();
    assert.deepEqual(dispatched, ["1"], "the ticket must be dispatched exactly once across two ticks");
  });

  it("stops an active session when the ticket becomes ineligible mid-session (AC2)", async () => {
    const tracker = new FakeTracker();
    tracker.issuesById.set("1", issue({ id: "1", state: "ready" }));
    const stopped: { id: string; reason: ReconcileReason }[] = [];
    const loop = new PollLoop(tracker, TRACKER, AGENT, {
      dispatch: () => {},
      stop: (id, reason) => stopped.push({ id, reason }),
    });

    await loop.tick();
    assert.equal(loop.getRunning().size, 1);

    // Ticket becomes ineligible: label removed after a required-label policy applies retroactively,
    // simulated here as dispatchable flipping to false.
    tracker.issuesById.set("1", issue({ id: "1", state: "ready", dispatchable: false }));
    await loop.tick();

    assert.equal(loop.getRunning().size, 0, "the session must no longer be tracked as running");
    assert.deepEqual(stopped, [{ id: "1", reason: "no_longer_routable" }]);
  });

  it("stops and cleans the workspace when the ticket reaches a terminal state", async () => {
    const tracker = new FakeTracker();
    tracker.issuesById.set("1", issue({ id: "1", state: "ready" }));
    let stopCall: { id: string; reason: ReconcileReason; cleanWorkspace: boolean } | undefined;
    const loop = new PollLoop(tracker, TRACKER, AGENT, {
      dispatch: () => {},
      stop: (id, reason, cleanWorkspace) => { stopCall = { id, reason, cleanWorkspace }; },
    });

    await loop.tick();
    tracker.issuesById.set("1", issue({ id: "1", state: "done" }));
    await loop.tick();

    assert.deepEqual(stopCall, { id: "1", reason: "terminal", cleanWorkspace: true });
  });

  it("stops a running ticket that moved to a state outside active_states without being terminal", async () => {
    const tracker = new FakeTracker();
    tracker.issuesById.set("1", issue({ id: "1", state: "ready" }));
    const stopped: ReconcileReason[] = [];
    const loop = new PollLoop(tracker, TRACKER, AGENT, {
      dispatch: () => {},
      stop: (_id, reason) => stopped.push(reason),
    });

    await loop.tick();
    tracker.issuesById.set("1", issue({ id: "1", state: "on-hold" }));
    await loop.tick();

    assert.deepEqual(stopped, ["no_longer_active"]);
  });

  it("skips dispatch for the tick when the candidate fetch fails, without crashing", async () => {
    const tracker = new FakeTracker();
    tracker.failByStates = true;
    const dispatched: string[] = [];
    const loop = new PollLoop(tracker, TRACKER, AGENT, { dispatch: (i) => dispatched.push(i.id), stop: () => {} });
    await loop.tick();
    assert.deepEqual(dispatched, []);
  });

  it("keeps a running session alive when the reconciliation refresh fails", async () => {
    const tracker = new FakeTracker();
    tracker.issuesById.set("1", issue({ id: "1", state: "ready" }));
    const stopped: string[] = [];
    const loop = new PollLoop(tracker, TRACKER, AGENT, { dispatch: () => {}, stop: (id) => stopped.push(id) });
    await loop.tick();

    tracker.failByIds = true;
    await loop.tick();
    assert.equal(loop.getRunning().size, 1, "a refresh failure must keep the worker running, retried next tick");
    assert.deepEqual(stopped, []);
  });
});
