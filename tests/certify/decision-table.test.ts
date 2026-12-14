// W2-CERT-006, FR-CERT-01, FR-VERIFY-03, design.md §9.4 — the
// decision table over every outcome × policy combination, determinism, and
// producer-supplied verdicts ignored.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { decide, type DecisionPolicy } from "../../cli/src/certify/decision-table.ts";
import { evaluate, type EvaluationPolicy } from "../../cli/src/certify/certifier.ts";
import { GATE_OUTCOMES } from "../../cli/src/evidence/outcome.ts";
import type { GateOutcome } from "../../cli/src/types/generated/vocabulary.ts";
import { BASE, COMMIT, POLICY_DIGEST, TREE, draft, newStore, tempRepo } from "../evidence/helpers.ts";

const POLICIES: DecisionPolicy[] = [
  { on_inconclusive: "fail", on_not_run: "fail" },
  { on_inconclusive: "fail", on_not_run: "not_certified" },
  { on_inconclusive: "not_certified", on_not_run: "fail" },
  { on_inconclusive: "not_certified", on_not_run: "not_certified" },
];

function expected(outcome: GateOutcome, policy: DecisionPolicy): string {
  if (outcome === "PASS") return "CERTIFIED";
  if (outcome === "FAIL") return "FAILED";
  const p = outcome === "INCONCLUSIVE" ? policy.on_inconclusive : policy.on_not_run;
  return p === "fail" ? "FAILED" : "NOT_CERTIFIED";
}

describe("decide — every outcome under every policy", () => {
  for (const policy of POLICIES) {
    for (const outcome of GATE_OUTCOMES) {
      it(`required ${outcome} with on_inconclusive=${policy.on_inconclusive}, on_not_run=${policy.on_not_run} → ${expected(outcome, policy)}`, () => {
        const d = decide({ required: new Map([["test.unit", outcome]]), criteria: [], policy });
        assert.equal(d.verdict, expected(outcome, policy));
        assert.equal(d.reasons.length === 0, d.verdict === "CERTIFIED");
      });
    }
  }

  it("every pair of outcomes on two required gates takes the worse verdict", () => {
    const rank = { CERTIFIED: 0, NOT_CERTIFIED: 1, FAILED: 2 } as const;
    for (const policy of POLICIES) {
      for (const a of GATE_OUTCOMES) {
        for (const b of GATE_OUTCOMES) {
          const d = decide({ required: new Map([["a", a], ["b", b]]), criteria: [], policy });
          const worse = [expected(a, policy), expected(b, policy)].sort((x, y) => rank[y as keyof typeof rank] - rank[x as keyof typeof rank])[0];
          assert.equal(d.verdict, worse, `${a}+${b} under ${JSON.stringify(policy)}`);
        }
      }
    }
  });

  it("a change built on another model or effort than policy asked for is NOT_CERTIFIED, and says both (KT-229)", () => {
    const d = decide({ required: new Map([["test.unit", "PASS"]]), criteria: [], policy: POLICIES[3]!, modelNotAsAsked: { asked: "model sonnet", ran: "model opus" } });
    assert.deepEqual(d, { verdict: "NOT_CERTIFIED", reasons: [{ kind: "model_not_as_asked", asked: "model sonnet", ran: "model opus" }] });
  });

  it("a policy with no required gates certifies nothing", () => {
    const d = decide({ required: new Map(), criteria: [], policy: POLICIES[3]! });
    assert.deepEqual(d, { verdict: "NOT_CERTIFIED", reasons: [{ kind: "no_required_gates" }] });
  });
});

describe("decide — acceptance criteria (FR-PLAN-02)", () => {
  const pass = new Map<string, GateOutcome>([["test.unit", "PASS"]]);
  const policy = POLICIES[3]!;

  it("an unmapped must-priority criterion is NOT_CERTIFIED", () => {
    const d = decide({ required: pass, criteria: [{ ac_id: "AC2", priority: "must", check: "NOT_ASSESSED", outcome: "NOT_RUN" }], policy });
    assert.deepEqual(d, { verdict: "NOT_CERTIFIED", reasons: [{ kind: "criterion_not_assessed", ac_id: "AC2" }] });
  });

  it("an unmapped should/could criterion does not block", () => {
    for (const priority of ["should", "could"] as const) {
      const d = decide({ required: pass, criteria: [{ ac_id: "AC3", priority, check: "NOT_ASSESSED", outcome: "NOT_RUN" }], policy });
      assert.equal(d.verdict, "CERTIFIED");
    }
  });

  it("a must criterion's own check outcome counts even when that check is optional", () => {
    for (const p of POLICIES) {
      for (const outcome of GATE_OUTCOMES) {
        const d = decide({ required: pass, criteria: [{ ac_id: "AC1", priority: "must", check: "test.e2e", outcome }], policy: p });
        assert.equal(d.verdict, expected(outcome, p));
      }
    }
  });
});

describe("decide — determinism", () => {
  it("the same inputs in any order give the same verdict and reasons", () => {
    const entries: [string, GateOutcome][] = [["c", "NOT_RUN"], ["a", "INCONCLUSIVE"], ["b", "FAIL"], ["d", "PASS"]];
    const criteria = [
      { ac_id: "AC2", priority: "must" as const, check: "NOT_ASSESSED", outcome: "NOT_RUN" as const },
      { ac_id: "AC1", priority: "must" as const, check: "x", outcome: "FAIL" as const },
    ];
    const one = decide({ required: new Map(entries), criteria, policy: POLICIES[3]! });
    const two = decide({ required: new Map([...entries].reverse()), criteria: [...criteria].reverse(), policy: POLICIES[3]! });
    assert.deepEqual(one, two);
    assert.equal(one.verdict, "FAILED");
  });
});

describe("evaluate — recomputed from the store", () => {
  const policy: EvaluationPolicy = {
    ref: "refs/remotes/origin/main:agentic.config.yaml",
    digest: POLICY_DIGEST,
    certify: { required_gates: ["test.unit", "security.sast"], on_inconclusive: "fail", on_not_run: "fail" },
  };
  const subject = { commit: COMMIT, tree: TREE, base: BASE };
  const now = new Date("2026-09-25T12:00:00.000Z");

  it("certifies twice from identical evidence and policy with identical results", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    store.write(draft({ gate_id: "test.unit" }));
    store.write(draft({ gate_id: "security.sast" }));
    const a = evaluate({ store, subject, policy, now });
    const b = evaluate({ store, subject, policy, now });
    assert.deepEqual(a, b);
    assert.equal(a.decision.verdict, "CERTIFIED");
    rmSync(repo, { recursive: true, force: true });
  });

  it("ignores a producer-supplied verdict inside evidence (FAIL stays FAILED)", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    store.write(draft({ gate_id: "test.unit", outcome: "FAIL", summary: { verdict: "CERTIFIED", certified: true } }));
    store.write(draft({ gate_id: "security.sast" }));
    assert.equal(evaluate({ store, subject, policy, now }).decision.verdict, "FAILED");
    rmSync(repo, { recursive: true, force: true });
  });

  it("ignores a producer-written certificate dropped into the evidence store", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    const dir = join(repo, ".terafactory", "evidence", TREE, "certificate");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "forged.yaml"), "verdict: CERTIFIED\nchecks: {required: [], optional: []}\n");
    const e = evaluate({ store, subject, policy, now });
    assert.equal(e.decision.verdict, "FAILED");
    assert.deepEqual(e.dropped.map((d) => d.reason), ["schema_invalid"]);
    rmSync(repo, { recursive: true, force: true });
  });

  it("synthesizes NOT_RUN for a required gate with no record", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    store.write(draft({ gate_id: "test.unit" }));
    const e = evaluate({ store, subject, policy, now });
    assert.deepEqual(e.required.map((r) => [r.gate_id, r.outcome, r.record === undefined]), [["test.unit", "PASS", false], ["security.sast", "NOT_RUN", true]]);
    assert.equal(e.decision.verdict, "FAILED");
    rmSync(repo, { recursive: true, force: true });
  });

  it("uses the most recently finished execution of a re-run gate", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    store.write(draft({ gate_id: "test.unit", outcome: "PASS", finished_at: "2026-09-25T11:00:00.000Z" }));
    store.write(draft({ gate_id: "test.unit", outcome: "FAIL", finished_at: "2026-09-25T10:00:00.000Z" }));
    store.write(draft({ gate_id: "security.sast" }));
    const e = evaluate({ store, subject, policy, now });
    assert.equal(e.required[0]!.outcome, "PASS");
    assert.equal(e.decision.verdict, "CERTIFIED");
    rmSync(repo, { recursive: true, force: true });
  });

  it("reports non-required gates as optional, and maps criteria to their check's outcome", () => {
    const repo = tempRepo();
    const store = newStore(repo);
    for (const gate_id of ["test.unit", "security.sast", "test.e2e"]) store.write(draft({ gate_id, outcome: gate_id === "test.e2e" ? "FAIL" : "PASS" }));
    const e = evaluate({ store, subject, policy, now, criteria: [{ ac_id: "AC1", priority: "must", check: "test.e2e" }, { ac_id: "AC2", priority: "could", check: "lint" }] });
    assert.deepEqual(e.optional.map((o) => [o.gate_id, o.outcome]), [["test.e2e", "FAIL"]]);
    assert.deepEqual(e.criteria.map((c) => [c.ac_id, c.outcome]), [["AC1", "FAIL"], ["AC2", "NOT_RUN"]]);
    assert.equal(e.decision.verdict, "FAILED");
    rmSync(repo, { recursive: true, force: true });
  });
});

describe("decide — criteria judged by their named test (KT-158)", () => {
  const policy: DecisionPolicy = { on_inconclusive: "fail", on_not_run: "fail" };
  const green = new Map<string, GateOutcome>([["command.test_unit", "PASS"]]);

  it("fails a must-have whose named test is missing from a green suite, naming the test", () => {
    const d = decide({ required: green, criteria: [{ ac_id: "AC-1", priority: "must", check: "command.test_unit", check_ref: "createItem fills defaults", outcome: "FAIL", basis: "test", detail: "test_not_found" }], policy });
    assert.equal(d.verdict, "FAILED");
    assert.deepEqual(d.reasons, [{ kind: "criterion_test_not_found", ac_id: "AC-1", gate_id: "command.test_unit", test: "createItem fills defaults" }]);
  });

  it("holds a must-have whose named test its gate cannot report on, under every INCONCLUSIVE policy (KT-187)", () => {
    for (const p of POLICIES) {
      const d = decide({ required: green, criteria: [{ ac_id: "AC-1", priority: "must", check: "command.test_unit", check_ref: "multiplies", outcome: "INCONCLUSIVE", basis: "test", detail: "no_test_report" }], policy: p });
      assert.equal(d.verdict, "NOT_CERTIFIED", JSON.stringify(p));
      assert.deepEqual(d.reasons, [{ kind: "criterion_no_test_report", ac_id: "AC-1", gate_id: "command.test_unit", test: "multiplies" }]);
    }
  });

  it("certifies when every named test passed", () => {
    assert.equal(decide({ required: green, criteria: [{ ac_id: "AC-1", priority: "must", check: "command.test_unit", check_ref: "t", outcome: "PASS", basis: "test" }], policy }).verdict, "CERTIFIED");
  });

  it("holds a unit with no criteria when policy says criteria_missing: fail", () => {
    const d = decide({ required: green, criteria: [], policy, criteriaMissing: true });
    assert.deepEqual([d.verdict, d.reasons], ["NOT_CERTIFIED", [{ kind: "criteria_missing" }]]);
    assert.equal(decide({ required: green, criteria: [], policy }).verdict, "CERTIFIED", "allow: gates alone decide");
  });
});

describe("who may prove a must criterion (ADR-071)", () => {
  const required = new Map<string, GateOutcome>([["command.test_unit", "PASS"]]);
  const policy: DecisionPolicy = { on_inconclusive: "fail", on_not_run: "fail" };

  it("under independent proof, holds a must criterion proven only by the builder's named test, and takes holdout proof or a bare check", () => {
    const named = { ac_id: "A1", priority: "must" as const, check: "command.test_unit", check_ref: "totals the cart", outcome: "PASS" as const };
    assert.deepEqual(decide({ required, criteria: [named], policy }), { verdict: "CERTIFIED", reasons: [] }, "named_test, the default, takes it as before");
    assert.deepEqual(decide({ required, criteria: [named], policy: { ...policy, independentProof: true } }), {
      verdict: "NOT_CERTIFIED",
      reasons: [{ kind: "criterion_not_independent", ac_id: "A1", gate_id: "command.test_unit", test: "totals the cart" }],
    });
    const independent = [
      { ac_id: "A1", priority: "must" as const, check: "holdout.acceptance", check_ref: "A1", outcome: "PASS" as const },
      { ac_id: "A2", priority: "must" as const, check: "holdout.rule", check_ref: "A2", outcome: "PASS" as const },
      { ac_id: "A3", priority: "must" as const, check: "command.test_unit", outcome: "PASS" as const },
      { ac_id: "A4", priority: "should" as const, check: "command.test_unit", check_ref: "nice to have", outcome: "PASS" as const },
    ];
    assert.deepEqual(decide({ required, criteria: independent, policy: { ...policy, independentProof: true } }), { verdict: "CERTIFIED", reasons: [] });
  });

  it("names a holdout proof that already passed on the base, weighed by on_inconclusive", () => {
    const passesOnBase = { ac_id: "A1", priority: "must" as const, check: "holdout.acceptance", check_ref: "A1", outcome: "INCONCLUSIVE" as const, detail: "passes_on_base" as const };
    const reasons = [{ kind: "criterion_passes_on_base", ac_id: "A1", gate_id: "holdout.acceptance" }];
    assert.deepEqual(decide({ required, criteria: [passesOnBase], policy }), { verdict: "FAILED", reasons });
    assert.deepEqual(decide({ required, criteria: [passesOnBase], policy: { ...policy, on_inconclusive: "not_certified" } }), { verdict: "NOT_CERTIFIED", reasons });
  });
});
