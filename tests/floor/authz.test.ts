// W7-AUTH-002 seven-role authorization. docs/design.md §13.3-§13.4;
// PRD §9.5; FR-PERSONA-01.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  authzMatrix, decisionFor, grants, anyRoleGrants, authorizeAction, runVisible, eventReadable,
  AuthzDeniedError, PERSONAS, type Decision,
} from "../../cli/src/floor/authz.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { startFloor, type TestFloor } from "./helpers.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";

const SCHED = { kind: "system" as const, component: "scheduler" };
const RELEASE = { kind: "system" as const, component: "release_service" };
const GATE = { kind: "adapter" as const, component: "ci" };

describe("authz engine: decision words", () => {
  it("loads the matrix with a row for every capability the floor checks, including the new views", () => {
    const ids = authzMatrix().capabilities.map((c) => c.id);
    for (const id of ["own_ticket_status", "all_active_units", "redacted_transcript", "diff_and_files", "gate_evidence", "policy", "stop_own_unit", "stop_factory", "typed_recovery", "evidence_export", "routing_telemetry", "signed_history", "team_view", "estate_view"]) {
      assert.ok(ids.includes(id), `missing row ${id}`);
    }
    assert.equal(decisionFor("routing_telemetry", "executive"), "read");
    assert.equal(decisionFor("signed_history", "stakeholder"), "own");
    assert.equal(decisionFor("team_view", "stakeholder"), "none");
  });

  it("gives each decision word one meaning, and relationship words deny without a recorded fact", () => {
    const cases: [Decision, object, boolean][] = [
      ["read", {}, true], ["yes", {}, true], ["full", {}, true], ["closed_operator_set", {}, true],
      ["none", {}, false], ["no", {}, false],
      ["aggregate", {}, false], ["aggregate", { aggregate: true }, true],
      ["summary", {}, false], ["summary", { summary: true }, true], ["summary", { aggregate: true }, true],
      ["historical", { runSettled: false }, false], ["historical", { runSettled: true }, true],
      ["own", {}, false], ["own", { own: true }, true],
      ["assigned", {}, false], ["assigned", { assigned: true }, true], ["assigned_recovery", { assigned: true }, true],
      ["relevant", {}, false], ["relevant", { relevant: true }, true],
      ["revision", {}, false], ["revision", { revision: true }, true],
      ["neutral", {}, false], ["neutral", { own: true, assigned: true, aggregate: true, runSettled: true }, false],
      ["except_change_policy", {}, true], ["except_change_policy", { policyChange: false }, true], ["except_change_policy", { policyChange: true }, false],
    ];
    for (const [d, subject, want] of cases) assert.equal(grants(d, subject), want, `${d} on ${JSON.stringify(subject)}`);
  });

  it("takes the union of roles for actions and for field classes alike: a role added never takes access away (ADR-113)", () => {
    const roles: Persona[] = ["engineering_lead", "executive"];
    assert.equal(anyRoleGrants("gate_evidence", roles, {}), true, "the lead's read is not narrowed by the executive's aggregate");
    assert.equal(anyRoleGrants("gate_evidence", [], {}), false, "no roles, no fields");
    assert.equal(eventReadable("gate.finished", roles, {}), true);
    assert.equal(eventReadable("gate.finished", ["executive"], {}), false, "the executive alone still reads no evidence");
    assert.equal(eventReadable("unit.state_changed", roles, {}), true, "lifecycle facts belong to no field class");
    // QA, 2026-10-28: an Admin, Engineer, Engineering Lead and Product Owner was shown "Hidden for your role" on a unit's timeline.
    assert.equal(anyRoleGrants("redacted_transcript", ["admin", "engineer", "engineering_lead", "product_owner"], {}), true);
  });

  it("never lets Admin grant or narrow: its field rows are neutral (ADR-078)", () => {
    assert.equal(anyRoleGrants("redacted_transcript", ["admin", "engineering_lead"], {}), true);
    assert.equal(anyRoleGrants("redacted_transcript", ["admin"], {}), false, "Admin alone reads no transcript");
    assert.equal(eventReadable("gate.finished", ["admin", "engineering_lead"], {}), true);
  });

  it("gives the Delivery Lead every recovery but the one that changes policy", () => {
    authorizeAction("typed_recovery", ["delivery_lead"], { policyChange: false });
    assert.throws(() => authorizeAction("typed_recovery", ["delivery_lead"], { policyChange: true }), /delivery_lead: except_change_policy/);
    authorizeAction("typed_recovery", ["engineering_lead"], { policyChange: true });
  });

  it("names every role's decision when it denies an action", () => {
    assert.throws(() => authorizeAction("stop_factory", ["engineer", "executive"], {}), (e: unknown) =>
      e instanceof AuthzDeniedError && e.failure_mode === "authz.denied" && /engineer: none, executive: none/.test(e.message));
    assert.throws(() => authorizeAction("stop_factory", [], {}), /the identity has no roles/);
    authorizeAction("stop_factory", ["engineer", "engineering_lead"], {});
  });

  it("shows active runs to the delivery roles, ended runs to the auditor, and own tickets to everyone who reads them", () => {
    const seesActive = PERSONAS.filter((p) => runVisible([p], { runSettled: false }));
    assert.deepEqual(seesActive, ["engineering_lead", "delivery_lead", "product_owner", "engineer"]);
    const seesEnded = PERSONAS.filter((p) => runVisible([p], { runSettled: true }));
    assert.deepEqual(seesEnded, ["engineering_lead", "delivery_lead", "product_owner", "engineer", "auditor"], "the auditor reads any ended run; QA, the reviewer and the stakeholder need a relationship");
    const ownTicket = PERSONAS.filter((p) => runVisible([p], { runSettled: false, own: true }));
    assert.deepEqual(ownTicket, ["admin", "engineering_lead", "delivery_lead", "product_owner", "engineer", "qa", "reviewer", "stakeholder"], "own tickets are readable once the relationship is recorded");
  });
});

describe("authz on floor routes (deny before any projection is built)", () => {
  let root: string;
  let floor: TestFloor;
  const users: Record<string, Persona[]> = {
    op: ["engineering_lead"], aud: ["auditor"], mgr: ["executive"], req: ["stakeholder"], rev: ["reviewer"], eng: ["engineer"], qa: ["qa"], opmgr: ["engineering_lead", "executive"], adm: ["admin"],
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-authz-"));
    const runs = join(root, ".terafactory", "runtime", "runs");
    mkdirSync(runs, { recursive: true });
    const active = RunRegistry.create(join(runs, "RUN-A"), "none:a", SCHED, undefined, { runId: "RUN-A" });
    active.transitionUnit("U1", "planned", SCHED);
    active.recordUnitEvent("U1", "gate.finished", { gate_id: "tests", outcome: "PASS", evidence_id: "EV1" }, GATE);
    const ended = RunRegistry.create(join(runs, "RUN-T"), "none:t", SCHED, undefined, { runId: "RUN-T" });
    ended.recordUnitEvent("U2", "gate.finished", { gate_id: "tests", outcome: "PASS", evidence_id: "EV2" }, GATE);
    ended.endRun("released", RELEASE);
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: Object.entries(users).map(([id, roles]) => ({ id, roles })) } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function as(user: string): Promise<TestFloor> {
    await floor.signIn(user);
    return floor;
  }
  const runIds = async (user: string): Promise<string[]> => (JSON.parse((await (await as(user)).call("/api/runs")).body) as { run_id: string }[]).map((r) => r.run_id);
  const types = async (user: string, run: string): Promise<string[]> => (JSON.parse((await (await as(user)).call(`/api/runs/${run}/events`)).body) as { type: string }[]).map((e) => e.type);

  it("shows the operator every run, with gate evidence", async () => {
    assert.deepEqual(await runIds("op"), ["RUN-A", "RUN-T"]);
    assert.ok((await types("op", "RUN-A")).includes("gate.finished"));
  });

  it("shows the auditor ended runs only, and refuses the active one", async () => {
    assert.deepEqual(await runIds("aud"), ["RUN-T"]);
    assert.ok((await types("aud", "RUN-T")).includes("gate.finished"));
    const r = await (await as("aud")).call("/api/runs/RUN-A/events");
    assert.equal(r.status, 403);
    const body = JSON.parse(r.body);
    assert.equal(body.failure_mode, "authz.denied");
    assert.match(body.detail, /auditor/);
  });

  it("refuses individual runs to roles whose access depends on facts not yet recorded, to the aggregate-only executive and to Admin alone", async () => {
    for (const user of ["mgr", "req", "rev", "qa", "adm"]) {
      assert.deepEqual(await runIds(user), [], `${user} lists nothing`);
      assert.equal((await (await as(user)).call("/api/runs/RUN-A")).status, 403, `${user} is refused RUN-A`);
      assert.equal((await (await as(user)).call("/api/runs/RUN-A/stream")).status, 403, `${user} is refused the stream`);
    }
  });

  it("lets an operator who is also a manager see runs and gate evidence, the manager role taking nothing away (ADR-113)", async () => {
    assert.deepEqual(await runIds("opmgr"), ["RUN-A", "RUN-T"]);
    const seen = await types("opmgr", "RUN-A");
    assert.ok(seen.includes("unit.state_changed"));
    assert.ok(seen.includes("gate.finished"));
  });
});
