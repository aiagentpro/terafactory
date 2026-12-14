// W7-AUTH-005: requester and assignee are recorded facts, so the
// matrix's own, assigned and relevant grants let people see their work, and
// a reassignment revokes access on the next request. design.md §13.3;
// FR-PERSONA-01, FR-INTAKE-01.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { intake, recordedRelationship } from "../../cli/src/services/intake.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import { subjectFor } from "../../cli/src/floor/relationships.ts";
import { toLoopIssue } from "../../cli/src/loop/shell-tracker.ts";
import type { FactoryState } from "../../cli/src/types/generated/factory-state.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";
import { seedSampleFloor } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const types = (runDir: string): string[] => readEventLog(eventsPath(runDir)).map((e) => e.type);

describe("intake records who asked and who is assigned", () => {
  it("records title and relationship once, and a change only when the tracker reports one", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-rel-intake-"));
    try {
      const rel = { requester: "priya@example.test", assignees: ["eng-b", "eng-a"] };
      const first = intake({ consumerRoot: root, sourceKey: "tracker:github:42", title: `Fix login ghp_${"Z".repeat(36)}`, relationship: rel });
      const received = readEventLog(eventsPath(first.runDir)).find((e) => e.type === "intake.received")!.payload as Record<string, unknown>;
      assert.deepEqual(received.assignees, ["eng-a", "eng-b"], "sorted, so equal facts are equal bytes");
      assert.equal(received.requester, "priya@example.test");
      assert.doesNotMatch(String(received.title), /ghp_/, "a title is redacted before it is recorded");

      intake({ consumerRoot: root, sourceKey: "tracker:github:42", relationship: { requester: "priya@example.test", assignees: ["eng-a", "eng-b"] } });
      intake({ consumerRoot: root, sourceKey: "tracker:github:42" });
      assert.deepEqual(types(first.runDir).filter((t) => t === "intake.relationship_changed"), [], "the same relationship, or none reported, records nothing");

      intake({ consumerRoot: root, sourceKey: "tracker:github:42", relationship: { requester: "priya@example.test", assignees: ["eng-c"] } });
      assert.deepEqual(recordedRelationship(first.runDir), { requester: "priya@example.test", assignees: ["eng-c"] });
      const run = projectFactoryState(loadFactoryEvents(root), { now: new Date() }).runs[first.runId]!;
      assert.deepEqual([run.requester, run.assignees], ["priya@example.test", ["eng-c"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("carries the tracker's reporter and co-assignees into the loop's issue", () => {
    const issue = toLoopIssue({ key: "42", title: "t", description: null, state: "open", labels: [], url: null, priority: null, updated_at: null, blocked_by: [], reporter: "priya", assignees: ["eng-a"] });
    assert.deepEqual(issue.relationship, { requester: "priya", assignees: ["eng-a"] });
    const bare = toLoopIssue({ key: "43", title: "t", description: null, state: "open", labels: [], url: null, priority: null, updated_at: null, blocked_by: [] });
    assert.deepEqual(bare.relationship, { requester: null, assignees: [] });
  });
});

describe("relationship subjects", () => {
  const state = (over: Partial<FactoryState["runs"][string]> = {}): FactoryState => ({
    runs: { R: { source: "tracker:jira:K-1", status: "in_progress", policy_digest: null, budget: {}, started_at: "2026-09-26T00:00:00Z", requester: "Priya@Example.test", assignees: ["eng-a"], ...over } },
    units: { "K-1": { run_id: "R", state: "verifying", station: "Testing", gates: { e2e: { outcome: "PASS" } } } },
    frontier: [], wip: {}, throughput: { certified_per_day: 0, released_per_day: 0, cost_per_certified_change_usd: 0 }, projection: { last_event_id: null, age_ms: 0 },
  });
  it("matches ids and membership aliases without case, and grants nothing to a stranger", () => {
    assert.equal(subjectFor({ id: "priya", aliases: ["priya@example.test"] }, state(), "R").own, true);
    assert.equal(subjectFor({ id: "eng-a" }, state(), "R").assigned, true);
    const stranger = subjectFor({ id: "sam" }, state(), "R");
    assert.deepEqual([stranger.own, stranger.assigned, stranger.relevant, stranger.revision], [false, false, false, false]);
    assert.equal(subjectFor({ id: "sam" }, state({ requester: null }), "R").own, false, "no requester on record is no one's");
  });
  it("makes a unit relevant to the QA lead who owns one of its gates, or every unit with *", () => {
    assert.equal(subjectFor({ id: "qa", owns_checks: ["e2e"] }, state(), "R").relevant, true);
    assert.equal(subjectFor({ id: "qa", owns_checks: ["lint"] }, state(), "R").relevant, false);
    assert.equal(subjectFor({ id: "qa", owns_checks: ["*"] }, state(), "R").relevant, true);
  });
});

describe("the floor honours recorded relationships", () => {
  let root: string;
  let floor: TestFloor;
  const members: { id: string; roles: Persona[]; aliases?: string[]; owns_checks?: string[] }[] = [
    { id: "priya", roles: ["stakeholder"], aliases: ["priya@example.test"] },
    { id: "eng-a", roles: ["engineer"] },
    { id: "qa", roles: ["qa"], owns_checks: ["unit"] },
    { id: "nobody", roles: ["stakeholder", "reviewer"] },
  ];
  const floorUnits = async (user: string): Promise<string[]> => {
    await floor.signIn(user);
    const r = await floor.call("/api/floor");
    return r.status === 200 ? Object.keys(JSON.parse(r.body).units).sort() : [];
  };
  // The sample runs were not created through intake's claim, so the tracker's report is recorded on the run directly.
  const relate = (rel: { requester: string; assignees: string[] }): void =>
    RunRegistry.resume(join(root, ".terafactory", "runtime", "runs", "RUN-KT-203")).recordRunEvent("intake.relationship_changed", rel, { kind: "system", component: "intake" });
  const post = (path: string, body: unknown) => floor.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-rel-floor-"));
    seedSampleFloor(root);
    // was asked for by Priya and is assigned to eng-a; the rest have no relationship on record.
    relate({ requester: "priya@example.test", assignees: ["eng-a"] });
    const { SAMPLE_POLICY } = await import("./sample-floor.ts");
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: members } }, {
      controls: { deps: { currentPolicyDigest: async () => SAMPLE_POLICY, currentTicket: async () => null, environmentHealthy: async () => true }, tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] } },
    });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("shows a stakeholder only the units they asked for, and an engineer every unit of the project (ADR-078)", async () => {
    assert.deepEqual(await floorUnits("priya"), ["KT-203"]);
    const engineerSees = await floorUnits("eng-a");
    assert.ok(engineerSees.includes("KT-203") && engineerSees.includes("KT-199"));
    assert.deepEqual(await floorUnits("nobody"), [], "an identity with no recorded relationship sees nothing");
    await floor.signIn("priya");
    assert.equal((await floor.call("/api/units/KT-203")).status, 200);
    assert.equal((await floor.call("/api/units/KT-199")).status, 403);
  });

  it("shows a QA lead the units whose gates they own", async () => {
    assert.deepEqual(await floorUnits("qa"), ["GH-80", "KT-188", "KT-190", "KT-196", "KT-199", "KT-201"]);
  });

  it("lets the requester stop their own unit and the assigned engineer recover it, and no one else", async () => {
    await floor.signIn("nobody");
    assert.equal((await post("/api/actions/stop", { unit_id: "KT-203" })).status, 403);
    await floor.signIn("priya");
    assert.equal((await post("/api/actions/stop", { unit_id: "KT-199" })).status, 403);
    assert.equal((await post("/api/actions/stop", { unit_id: "KT-203" })).status, 202);
    await floor.signIn("eng-a");
    assert.equal((await post("/api/actions/recover", { unit_id: "KT-203", action: "resume" })).status, 202);
  });

  it("revokes what a relationship granted on the next request once the ticket changes hands", async () => {
    relate({ requester: "sam@example.test", assignees: ["eng-z"] });
    assert.deepEqual(await floorUnits("priya"), [], "the stakeholder no longer asked for it");
    await floor.signIn("priya");
    assert.equal((await floor.call("/api/units/KT-203")).status, 403);
    await floor.signIn("eng-a");
    assert.equal((await post("/api/actions/recover", { unit_id: "KT-203", action: "resume" })).status, 403, "the engineer may no longer recover a unit not assigned to them");
  });
});
