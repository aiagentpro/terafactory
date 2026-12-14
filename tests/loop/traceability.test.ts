// W4-PLAN-003, FR-PLAN-02. Every acceptance criterion maps to an
// executable check or explicit NOT_ASSESSED; the traceability audit is
// PASS only when 100% of must-priority criteria are covered. Every report
// validates against the frozen-style traceability-report contract.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { auditTraceability, criteriaFromDescription, criteriaFromTicket, criteriaForTicket, writeTraceabilityReport } from "../../cli/src/loop/traceability.ts";
import { renderChildDescription } from "../../cli/src/loop/decompose.ts";
import { criterionLines } from "../../cli/src/services/control.ts";
import type { Issue } from "../../cli/src/loop/workflow.ts";
import type { AcceptanceCriterion } from "../../cli/src/types/generated/unit-plan.ts";
import type { TraceabilityReport } from "../../cli/src/types/generated/traceability-report.ts";
import { buildAjv, compileContract } from "../contracts/ajv-helper.ts";

const validate = compileContract(buildAjv(), "traceability-report.schema.yaml");

function ac(id: string, priority: AcceptanceCriterion["priority"], check: string, checkRef?: string): AcceptanceCriterion {
  return { ac_id: id, given: "g", when: "w", then: "t", priority, check, ...(checkRef !== undefined ? { check_ref: checkRef } : {}) };
}

function ticket(description: string | null): Issue {
  return { id: "1", native_ref: null, identifier: "DEMO-9", title: "t", description, priority: null, state: "Ready", branch_name: null, url: null, assignee_id: null, labels: [], blocked_by: [], dispatchable: true, created_at: null, updated_at: null };
}

function audited(unitId: string, criteria: readonly AcceptanceCriterion[] | null): TraceabilityReport {
  const report = auditTraceability(unitId, criteria);
  assert.ok(validate(report), JSON.stringify(validate.errors));
  return report;
}

describe("auditTraceability (FR-PLAN-02)", () => {
  it("PASS when every must-priority criterion maps to an executable check", () => {
    const r = audited("U1", [ac("A1", "must", "test.unit", "health.returns-200"), ac("A2", "must", "pack.data.row-count", "orders"), ac("A3", "could", "NOT_ASSESSED")]);
    assert.equal(r.outcome, "PASS");
    assert.equal(r.reason, "all_must_covered");
    assert.equal(r.coverage, 1);
    assert.deepEqual(r.entries.map((e) => e.status), ["covered", "covered", "not_assessed"]);
  });

  it("FAIL when a must-priority criterion is NOT_ASSESSED, naming it", () => {
    const r = audited("U1", [ac("A1", "must", "test.unit", "x"), ac("A2", "must", "NOT_ASSESSED")]);
    assert.equal(r.outcome, "FAIL");
    assert.equal(r.reason, "must_not_assessed");
    assert.deepEqual(r.uncovered_must, ["A2"]);
    assert.equal(r.must_total, 2);
    assert.equal(r.must_covered, 1);
    assert.equal(r.coverage, 0.5);
  });

  it("a bare check covers a must criterion, proven by that check's outcome (ADR-070 existing check)", () => {
    const r = audited("U1", [ac("A1", "must", "test.unit")]);
    assert.equal(r.outcome, "PASS");
    assert.deepEqual(r.uncovered_must, []);
  });

  it("a must criterion with NOT_ASSESSED is not covered", () => {
    const r = audited("U1", [ac("A1", "must", "NOT_ASSESSED")]);
    assert.equal(r.outcome, "FAIL");
    assert.deepEqual(r.uncovered_must, ["A1"]);
  });

  it("only must-priority criteria gate: should/could NOT_ASSESSED still passes, with no must at all a vacuous PASS", () => {
    assert.equal(audited("U1", [ac("A1", "must", "test.e2e", "flow"), ac("A2", "should", "NOT_ASSESSED")]).outcome, "PASS");
    const vacuous = audited("U2", [ac("A1", "should", "NOT_ASSESSED")]);
    assert.equal(vacuous.outcome, "PASS");
    assert.equal(vacuous.coverage, 1);
  });

  it("FAIL when the unit has no acceptance criteria at all", () => {
    const r = audited("U1", []);
    assert.equal(r.outcome, "FAIL");
    assert.equal(r.reason, "no_acceptance_criteria");
  });

  it("INCONCLUSIVE — never a guess — when the unit's criteria are not machine-mapped", () => {
    const r = audited("U1", null);
    assert.equal(r.outcome, "INCONCLUSIVE");
    assert.equal(r.reason, "criteria_not_mapped");
  });
});

describe("criteriaFromTicket — the unit block the decomposition station writes", () => {
  it("reads back exactly the criteria a child ticket was created with, and the audit covers 100% of its must criteria", () => {
    const criteria = [ac("DEMO-9-AC1", "must", "test.integration", "health.route"), ac("DEMO-9-AC2", "should", "NOT_ASSESSED")];
    const body = renderChildDescription({ ref: "api", title: "t", acceptance_criteria: [criteria[0]!, criteria[1]!], predicted_files: ["src/a.ts"], risk: { level: "low" } }, "DEMO-1");

    const read = criteriaFromTicket(ticket(body));
    assert.deepEqual(read, criteria);
    const r = audited("DEMO-9", read);
    assert.equal(r.outcome, "PASS");
    assert.equal(r.must_covered, r.must_total);
  });

  it("a hand-written ticket, or one whose block is malformed, has no machine-mapped criteria", () => {
    assert.equal(criteriaFromTicket(ticket("Add a health endpoint.")), null);
    assert.equal(criteriaFromTicket(ticket(null)), null);
    assert.equal(criteriaFromTicket(ticket("```tera-unit\n{not json\n```")), null);
  });
});

describe("writeTraceabilityReport", () => {
  it("persists the report under the run and it validates against the contract", () => {
    const runDir = mkdtempSync(join(tmpdir(), "tera-trace-"));
    try {
      const path = writeTraceabilityReport(runDir, auditTraceability("DEMO-9", [ac("A1", "must", "NOT_ASSESSED")]));
      assert.equal(path, join(runDir, "traceability", "DEMO-9.yaml"));
      const persisted = parseYaml(readFileSync(path, "utf8"));
      assert.ok(validate(persisted), JSON.stringify(validate.errors));
      assert.equal((persisted as TraceabilityReport).outcome, "FAIL");
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("criteria written in a ticket as AC lines (KT-154)", () => {
  const description = [
    "Implement createItem in src/item.ts.",
    "DEMO-1-AC1: given only a title, when createItem is called, then the defaults are filled (check: command.test_unit::createItem fills defaults).",
    "  DEMO-1-AC2: given a 600-character title, when validateItem is called, then it is rejected (check: command.test_unit).",
    "Not a criterion: given this, when that, then nothing (no check named)",
  ].join("\n");

  it("reads each AC line as a must-have mapped to its gate and test", () => {
    assert.deepEqual(criteriaFromDescription(description), [
      { ac_id: "DEMO-1-AC1", given: "only a title", when: "createItem is called", then: "the defaults are filled", priority: "must", check: "command.test_unit", check_ref: "createItem fills defaults" },
      { ac_id: "DEMO-1-AC2", given: "a 600-character title", when: "validateItem is called", then: "it is rejected", priority: "must", check: "command.test_unit" },
    ]);
  });

  it("covers a criterion that names its test and one that names a bare check", () => {
    const report = auditTraceability("DEMO-1", criteriaFromDescription(description));
    assert.deepEqual(report.entries.map((e) => [e.ac_id, e.status]), [["DEMO-1-AC1", "covered"], ["DEMO-1-AC2", "covered"]]);
    assert.equal(report.outcome, "PASS");
  });

  it("gives a holdout criterion its own id as its reference, so nobody names a test (ADR-070)", () => {
    const [behaviour, rule] = criteriaFromDescription("AC-1: given a, when b, then c (check: holdout.acceptance).\nAC-2: given a, when b, then c (check: holdout.rule).")!;
    assert.deepEqual([behaviour!.check, behaviour!.check_ref, rule!.check, rule!.check_ref], ["holdout.acceptance", "AC-1", "holdout.rule", "AC-2"]);
  });

  it("is null for a description without AC lines, and a unit block wins over AC lines", () => {
    assert.equal(criteriaFromDescription("Just build it."), null);
    assert.equal(criteriaFromDescription(null), null);
    const issue = { description } as Issue;
    assert.equal(criteriaForTicket(issue)?.length, 2);
  });
});

// ADR-097: an outcome that chains "then" keeps every step, read from a ticket or typed on the floor alike.
describe("a criterion whose outcome chains then", () => {
  it("keeps the whole outcome after the first then, and the floor writes it back unchanged", () => {
    const [c] = criteriaFromDescription("AC-1: given an open modal, when Save is pressed, then the modal closes, then the list refreshes (check: holdout.acceptance).")!;
    assert.deepEqual([c!.given, c!.when, c!.then], ["an open modal", "Save is pressed", "the modal closes, then the list refreshes"]);
    assert.deepEqual(criterionLines("T-1", [{ given: "an open modal", when: "Save is pressed", then: "the modal closes, then the list refreshes", check: "holdout.acceptance" }]), ["  T-1-AC1: given an open modal, when Save is pressed, then the modal closes, then the list refreshes (check: holdout.acceptance)."]);
  });
});
