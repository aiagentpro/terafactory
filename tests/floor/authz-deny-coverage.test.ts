// W7-AUTH-004 exhaustive authorization deny coverage.
// NFR-SECURITY-02; PRD §9.5; docs/design.md §13.3.
//
// Every combination is generated from factory/schema/authz-matrix.yaml and
// judged by an oracle written here from the PRD's wording, independent of
// cli/src/floor/authz.ts. The suite fails unless every prohibited
// combination was exercised and denied.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  authzMatrix, grants, authorizeAction, runVisible, eventReadable, anyRoleGrants,
  AuthzDeniedError, PERSONAS, type Capability, type Decision, type Subject,
} from "../../cli/src/floor/authz.ts";
import { RunRegistry } from "../../cli/src/loop/run-registry.ts";
import { startFloor, type TestFloor } from "./helpers.ts";
import type { Persona } from "../../cli/src/types/generated/vocabulary.ts";

const FLAGS = ["runSettled", "aggregate", "summary", "own", "assigned", "relevant", "revision", "policyChange"] as const;

/** All 2^8 subjects a request can present. */
const SUBJECTS: Subject[] = Array.from({ length: 1 << FLAGS.length }, (_, bits) =>
  Object.fromEntries(FLAGS.map((f, i) => [f, (bits & (1 << i)) !== 0])) as Subject);

/** The PRD §9.5 meaning of each word, restated independently of the engine. */
function oracle(decision: Decision, s: Subject): boolean {
  if (["read", "yes", "full", "closed_operator_set"].includes(decision)) return true;
  if (decision === "none" || decision === "no") return false;
  // ADR-078: Admin's field rows grant nothing on their own.
  if (decision === "neutral") return false;
  // ADR-078: the Delivery Lead takes every recovery but the one that changes policy.
  if (decision === "except_change_policy") return !s.policyChange;
  if (decision === "aggregate") return !!s.aggregate;
  if (decision === "summary") return !!s.summary || !!s.aggregate;
  if (decision === "historical") return !!s.runSettled;
  if (decision === "own") return !!s.own;
  if (decision === "assigned" || decision === "assigned_recovery") return !!s.assigned;
  if (decision === "relevant") return !!s.relevant;
  if (decision === "revision") return !!s.revision;
  throw new Error(`oracle has no meaning for ${decision}`);
}

const CAPABILITIES = authzMatrix().capabilities.map((c) => c.id).filter((id) => id !== "live_mutable_actions") as Capability[];
const ACTIONS: Capability[] = ["stop_own_unit", "stop_factory", "typed_recovery", "evidence_export", "enter_work", "target_backlog", "approve_criteria", "raise_limit", "merge_pull_request", "configure_connections", "manage_credentials", "manage_people", "configure_policy", "grant_exception"];
const FIELD_EVENTS: [string, Capability][] = [
  ["harness.activity", "redacted_transcript"], ["harness.hook", "redacted_transcript"],
  ["gate.finished", "gate_evidence"], ["gate.invalidated", "gate_evidence"], ["evidence.recorded", "gate_evidence"], ["evidence.invalidated", "gate_evidence"],
  ["run.policy_resolved", "policy"],
];
const decisionOf = (cap: Capability, p: Persona): Decision => authzMatrix().capabilities.find((c) => c.id === cap)!.decisions[p];

let prohibited = 0;
let prohibitedDenied = 0;
const tally = (allowedByOracle: boolean, allowedByEngine: boolean): void => {
  if (!allowedByOracle) {
    prohibited++;
    if (!allowedByEngine) prohibitedDenied++;
  }
};

describe("deny coverage: every capability x persona x subject (NFR-SECURITY-02)", () => {
  it("denies every combination the PRD prohibits and grants every one it allows", () => {
    for (const cap of CAPABILITIES) {
      for (const persona of PERSONAS) {
        const d = decisionOf(cap, persona);
        for (const s of SUBJECTS) {
          const want = oracle(d, s);
          const got = grants(d, s);
          tally(want, got);
          assert.equal(got, want, `${cap} / ${persona} (${d}) on ${JSON.stringify(s)}`);
        }
      }
    }
  });

  it("denies every prohibited action for every single role, naming the rule", () => {
    for (const cap of ACTIONS) {
      for (const persona of PERSONAS) {
        for (const s of SUBJECTS) {
          const want = oracle(decisionOf(cap, persona), s);
          let got = true;
          try {
            authorizeAction(cap, [persona], s);
          } catch (e) {
            assert.ok(e instanceof AuthzDeniedError && e.failure_mode === "authz.denied" && e.message.includes(persona));
            got = false;
          }
          tally(want, got);
          assert.equal(got, want, `${cap} / ${persona} on ${JSON.stringify(s)}`);
        }
      }
    }
  });

  it("denies every multi-role combination the union rule prohibits, for actions and fields alike (ADR-113)", () => {
    for (let a = 0; a < PERSONAS.length; a++) {
      for (let b = a + 1; b < PERSONAS.length; b++) {
        const roles = [PERSONAS[a]!, PERSONAS[b]!];
        for (const cap of CAPABILITIES) {
          for (const s of SUBJECTS) {
            const union = roles.some((r) => oracle(decisionOf(cap, r), s));
            const gotUnion = anyRoleGrants(cap, roles, s);
            tally(union, gotUnion);
            assert.equal(gotUnion, union, `union ${cap} ${roles.join("+")}`);
          }
        }
      }
    }
  });

  it("withholds every field-class event from every role that may not read that class", () => {
    for (const [type, cap] of FIELD_EVENTS) {
      for (const persona of PERSONAS) {
        for (const s of SUBJECTS) {
          const want = oracle(decisionOf(cap, persona), s);
          const got = eventReadable(type, [persona], s);
          tally(want, got);
          assert.equal(got, want, `${type} / ${persona}`);
        }
      }
    }
  });

  it("hides every run a role may not see, per the own_ticket_status and all_active_units rows", () => {
    for (const persona of PERSONAS) {
      for (const s of SUBJECTS) {
        const related = !!s.own || !!s.assigned;
        const own = decisionOf("own_ticket_status", persona);
        const want = oracle(decisionOf("all_active_units", persona), s) || (own === "read" ? related : oracle(own, s));
        const got = runVisible([persona], s);
        tally(want, got);
        assert.equal(got, want, `run visibility / ${persona} on ${JSON.stringify(s)}`);
      }
    }
  });
});

describe("deny coverage: every role on every floor route", () => {
  let root: string;
  let floor: TestFloor;
  const SCHED = { kind: "system" as const, component: "scheduler" };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-deny-"));
    const runs = join(root, ".terafactory", "runtime", "runs");
    mkdirSync(runs, { recursive: true });
    RunRegistry.create(join(runs, "RUN-A"), "none:a", SCHED, undefined, { runId: "RUN-A" }).transitionUnit("U1", "planned", SCHED);
    RunRegistry.create(join(runs, "RUN-T"), "none:t", SCHED, undefined, { runId: "RUN-T" }).endRun("released", { kind: "system", component: "release_service" });
    floor = await startFloor(root, { provider: "local", membership: { source: "static", static: PERSONAS.map((p) => ({ id: p, roles: [p] })) } });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("refuses every run route to every role the matrix does not let see that run", async () => {
    for (const persona of PERSONAS) {
      await floor.signIn(persona);
      for (const [run, terminal] of [["RUN-A", false], ["RUN-T", true]] as const) {
        // No requester or assignee facts are recorded, so the relationship flags are false.
        const want = runVisible([persona], { runSettled: terminal });
        for (const route of [`/api/runs/${run}`, `/api/runs/${run}/events`]) {
          const r = await floor.call(route);
          tally(want, r.status === 200);
          assert.equal(r.status, want ? 200 : 403, `${persona} ${route}`);
          if (!want) assert.equal(JSON.parse(r.body).failure_mode, "authz.denied");
        }
      }
      const listed = (JSON.parse((await floor.call("/api/runs")).body) as { run_id: string }[]).map((r) => r.run_id);
      for (const [run, terminal] of [["RUN-A", false], ["RUN-T", true]] as const) {
        const want = runVisible([persona], { runSettled: terminal });
        tally(want, listed.includes(run));
        assert.equal(listed.includes(run), want, `${persona} list includes ${run}`);
      }
    }
  });

  after(() => {
    assert.ok(prohibited > 10_000, `expected the full matrix, saw ${prohibited} prohibited combinations`);
    assert.equal(prohibitedDenied, prohibited, `denied ${prohibitedDenied} of ${prohibited} prohibited combinations`);
  });
});
