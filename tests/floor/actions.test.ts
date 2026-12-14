// (W6-FLOOR-004): the floor's action routes. Only the closed set,
// only as JSON from this floor's origin, only for roles the matrix grants
// and on units the viewer can see; refusals are typed. design.md §8.5,
// §13.3; FR-FLOOR-04; ADR-042 (today's control set; ADR-063 lets stories add more).

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { eventsPath } from "../../cli/src/loop/run-registry.ts";
import { projectFactoryState } from "../../cli/src/readmodel/project.ts";
import { loadFactoryEvents } from "../../cli/src/readmodel/load.ts";
import type { FloorControls } from "../../cli/src/floor/server.ts";
import { SAMPLE_POLICY, seedSampleFloor } from "./sample-floor.ts";
import { startFloor, type TestFloor } from "./helpers.ts";

const CONTROLS: FloorControls = {
  deps: { currentPolicyDigest: async () => SAMPLE_POLICY, currentTicket: async () => null, environmentHealthy: async () => false },
  tracker: { kind: "kanban", kanbanPath: "kanban.md", activeState: "Ready", keyPrefix: "DEMO", backlogStates: [] },
  policyDigest: SAMPLE_POLICY,
};
const USERS = [
  { id: "op", roles: ["admin" as const, "engineering_lead" as const] }, { id: "mgr", roles: ["executive" as const] },
  { id: "req", roles: ["stakeholder" as const] }, { id: "eng", roles: ["engineer" as const] },
];

describe("floor actions", () => {
  let root: string;
  let floor: TestFloor;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    floor.call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const unitState = (id: string): string | undefined => projectFactoryState(loadFactoryEvents(root), { now: new Date() }).units[id]?.state;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-actions-"));
    seedSampleFloor(root);
    writeFileSync(join(root, "kanban.md"), "## Ready\n- [DEMO-1] First\n");
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: USERS } }, { controls: CONTROLS });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("tells each viewer which actions it may offer", async () => {
    await floor.signIn("op");
    const op = JSON.parse((await floor.call("/api/me")).body);
    assert.deepEqual(op.actions, { stop_unit: true, stop_line: true, recover: true, add_work: true, export: true, connect: false, configure: false, send_backlog: true, approve_criteria: true, raise_limit: false, manage_people: false, grant_exception: false, sign_as: [] });
    assert.equal(op.work_entry, "kanban");
    await floor.signIn("mgr");
    assert.deepEqual(JSON.parse((await floor.call("/api/me")).body).actions, { stop_unit: false, stop_line: false, recover: false, add_work: false, export: false, connect: false, configure: false, send_backlog: false, approve_criteria: false, raise_limit: false, manage_people: false, grant_exception: false, sign_as: [] });
  });

  it("stops a unit for an operator and records who did it", async () => {
    await floor.signIn("op");
    const r = await post("/api/actions/stop", { unit_id: "KT-203", reason: "wrong base" });
    assert.equal(r.status, 202);
    assert.deepEqual(JSON.parse(r.body), { ok: true, outcome: "stopped", units: ["KT-203"] });
    assert.equal(unitState("KT-203"), "halted");
    const action = readEventLog(eventsPath(join(root, ".terafactory", "runtime", "runs", "RUN-KT-203"))).find((e) => e.type === "operator_action");
    assert.equal(action?.actor.id, "op");
  });

  it("resumes it, and refuses a recovery the stop did not name", async () => {
    await floor.signIn("op");
    const wrong = await post("/api/actions/recover", { unit_id: "KT-203", action: "change_policy" });
    assert.equal(wrong.status, 409);
    assert.equal(JSON.parse(wrong.body).failure_mode, "control.recovery_not_named");
    const r = await post("/api/actions/recover", { unit_id: "KT-203", action: "resume" });
    assert.equal(r.status, 202);
    assert.equal(JSON.parse(r.body).outcome, "resumed");
    assert.equal(unitState("KT-203"), "building");
  });

  it("refuses a recovery whose change has not happened, with the reason", async () => {
    await floor.signIn("op");
    const r = await post("/api/actions/recover", { unit_id: "ENG-36", action: "change_policy" });
    assert.equal(r.status, 409);
    const body = JSON.parse(r.body);
    assert.equal(body.failure_mode, "recovery_no_relevant_change");
    assert.match(body.detail, /policy is unchanged/);
  });

  it("adds work to kanban.md", async () => {
    await floor.signIn("op");
    const r = await post("/api/actions/intake", { title: "Export invoices" });
    assert.equal(r.status, 202);
    assert.deepEqual(JSON.parse(r.body).units, ["DEMO-2"]);
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), /- \[DEMO-2\] Export invoices/);
  });

  it("adds work with its acceptance criteria, and refuses a malformed or unwritable one (KT-185)", async () => {
    await floor.signIn("op");
    const r = await post("/api/actions/intake", { title: "Multiply", description: "In src/add.js.", criteria: [{ given: "2 and 3", when: "multiply is called", then: "it returns 6", check: "command.test_unit", test: "multiplies" }] });
    assert.equal(r.status, 202);
    const key = JSON.parse(r.body).units[0] as string;
    assert.match(readFileSync(join(root, "kanban.md"), "utf8"), new RegExp(`- \\[${key}\\] Multiply\\n  In src/add\\.js\\.\\n  ${key}-AC1: given 2 and 3, when multiply is called, then it returns 6 \\(check: command\\.test_unit::multiplies\\)\\.`));
    const shape = await post("/api/actions/intake", { title: "x", criteria: [{ given: "a" }] });
    assert.deepEqual([shape.status, JSON.parse(shape.body).failure_mode], [400, "floor.bad_request"]);
    const unwritable = await post("/api/actions/intake", { title: "x", criteria: [{ given: "a, when b", when: "c", then: "d", check: "command.test_unit", test: "t" }] });
    assert.deepEqual([unwritable.status, JSON.parse(unwritable.body).failure_mode], [409, "control.bad_criterion"]);
  });

  it("denies roles the matrix does not grant, naming the rule", async () => {
    await floor.signIn("mgr");
    for (const [path, body] of [["/api/actions/stop", { unit_id: "KT-199" }], ["/api/actions/stop", { scope: "line" }], ["/api/actions/recover", { unit_id: "KT-201", action: "change_policy" }], ["/api/actions/intake", { title: "x" }]] as const) {
      const r = await post(path, body);
      assert.equal(r.status, 403, `${path} ${JSON.stringify(body)}`);
      assert.equal(JSON.parse(r.body).failure_mode, "authz.denied");
    }
    assert.equal(unitState("KT-199"), "verifying");
  });

  it("denies a unit action on a run the viewer cannot see, even with a stop grant", async () => {
    await floor.signIn("req");
    const r = await post("/api/actions/stop", { unit_id: "KT-199" });
    assert.equal(r.status, 403);
    assert.equal(unitState("KT-199"), "verifying");
    await floor.signIn("eng");
    assert.equal((await post("/api/actions/recover", { unit_id: "KT-201", action: "change_policy" })).status, 403, "assigned needs a recorded assignee (KT-126)");
  });

  it("takes only JSON from this floor's origin, and only the closed set", async () => {
    await floor.signIn("op");
    const form = await floor.call("/api/actions/stop", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "unit_id=KT-199" });
    assert.equal(form.status, 415);
    assert.equal((await post("/api/actions/stop", "[1]")).status, 415);
    assert.equal((await post("/api/actions/stop", { unit_id: "KT-199", pad: "x".repeat(20_000) })).status, 415);
    const cross = await post("/api/actions/stop", { unit_id: "KT-199" }, { origin: "https://evil.example" });
    assert.equal(cross.status, 403);
    assert.equal(JSON.parse(cross.body).failure_mode, "floor.forbidden_origin");
    for (const verb of ["approve", "merge", "transition", "comment", "message"]) {
      assert.equal((await post(`/api/actions/${verb}`, { unit_id: "KT-199" })).status, 404, verb);
    }
    assert.equal((await floor.call("/api/actions/stop")).status, 404, "GET is not an action");
    assert.equal((await post("/api/actions/stop", {})).status, 400);
    assert.equal((await post("/api/actions/recover", { unit_id: "KT-201", action: "approve" })).status, 400);
    assert.equal((await post("/api/actions/recover", { unit_id: "KT-201", action: "supersede_revision", commit: "not-a-sha" })).status, 400);
    assert.equal((await post("/api/actions/stop", { unit_id: "NOPE-1" })).status, 404);
    assert.equal(unitState("KT-199"), "verifying");
  });

  it("refuses signed-out callers and a floor started without controls", async () => {
    const out = await floor.call("/api/actions/stop", { method: "POST", signedIn: false, headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(out.status, 401);
    const bare = await startFloor(root);
    await bare.signIn("local-admin");
    const r = await bare.call("/api/actions/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "line" }) });
    await bare.close();
    assert.equal(r.status, 503);
  });

  it("stops and resumes the whole line", async () => {
    await floor.signIn("op");
    const stop = await post("/api/actions/stop", { scope: "line" });
    assert.equal(stop.status, 202);
    const stopped = JSON.parse(stop.body).units as string[];
    assert.ok(stopped.includes("KT-199"));
    const resume = await post("/api/actions/recover", { scope: "line" });
    assert.deepEqual(JSON.parse(resume.body).units, stopped);
    assert.equal(unitState("KT-199"), "building", "a unit stopped while verifying re-verifies through building (KT-206)");
  });
});
