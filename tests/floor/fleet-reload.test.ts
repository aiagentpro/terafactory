// ACQA-16: saving the project's settings rebuilt the floor's context and
// controls without the fleet, so the hosted line read "stopped", and its
// Start button launched a loop inside the platform's own container, which
// crashed at once. A floor whose line is the fleet keeps it across a save.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { keepFleet } from "../../cli/src/cli/floor.ts";
import type { FloorConnections, FloorControls } from "../../cli/src/floor/server.ts";
import type { FloorContext, LineReport } from "../../cli/src/floor/floor-api.ts";

const report: LineReport = { state: "waiting", next_pass_at: "2026-10-10T16:30:00Z", interval_ms: 30_000, last_pass: null };
const fleet = { line: async () => report };

const withLoopControls = (): FloorControls => ({
  deps: { currentPolicyDigest: async () => null, currentTicket: async () => null, environmentHealthy: async () => true },
  tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
  startLine: () => ({ ok: true, pid: 1 }),
  endLine: () => ({ ok: true }),
  restartLine: async () => ({ ok: true, pid: 1 }),
} as unknown as FloorControls);

const connections = {
  reloadControls: async () => withLoopControls(),
  reloadContext: async () => ({ project: { name: "p", defaultBranch: "main", trackers: [] }, workflowDigest: () => null, policy: async () => ({ digest: "sha256:0", document: {} }) } as FloorContext),
} as unknown as FloorConnections;

describe("keepFleet", () => {
  it("keeps the fleet as the line and drops the controls that start a loop here, after a save", async () => {
    const kept = keepFleet(connections, fleet);
    const context = await kept.reloadContext();
    assert.deepEqual(await context.line!(), report, "the line is still the fleet's");
    const controls = (await kept.reloadControls()) as unknown as Record<string, unknown>;
    assert.equal(controls["startLine"], undefined);
    assert.equal(controls["endLine"], undefined);
    assert.equal(controls["restartLine"], undefined);
    assert.ok(controls["tracker"], "its other controls stay");
  });

  it("drafts a ticket's criteria through the fleet, never in this process, once an agent is chosen to draft them, after a save too (KT-466)", async () => {
    const fleetDrafter = async () => ({ ok: false as const, detail: "by the fleet" });
    const own = async () => ({ ok: false as const, detail: "in this process" });
    const drafting = { ...connections, reloadControls: async () => ({ ...withLoopControls(), draftCriteria: own }) } as unknown as FloorConnections;
    const controls = await keepFleet(drafting, { ...fleet, draftCriteria: fleetDrafter }).reloadControls();
    assert.equal(controls!.draftCriteria, fleetDrafter);
    const agentless = await keepFleet(connections, { ...fleet, draftCriteria: fleetDrafter }).reloadControls();
    assert.equal(agentless!.draftCriteria, undefined, "no agent chosen: Add work says so, as on any floor");
  });

  it("is the connections as they were where the line is a loop on this machine", async () => {
    assert.equal(keepFleet(connections, undefined), connections);
    assert.equal((await connections.reloadContext()).line, undefined);
  });
});
