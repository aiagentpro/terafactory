// W1-CONTRACT-006 (scheduler/budget-ledger/recovery). docs/design.md
// §15 row 6, §11.3-§11.4, §7.4.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readFixture(name: string): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", "frontier", name);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("contract: scheduler-state.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "scheduler-state.schema.yaml");

  it("accepts a scheduler state with WIP counts, frontier and a conflict edge", () => {
    const doc = readFixture("scheduler-state.json");
    const ok = validate(doc);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("contract: budget-ledger.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "budget-ledger.schema.yaml");

  it("accepts both run-scoped and unit-scoped ledgers (FR-RUN-01)", () => {
    const ledgers = readFixture("budget-ledgers.json") as unknown[];
    assert.equal(ledgers.length, 2);
    for (const ledger of ledgers) {
      const ok = validate(ledger);
      assert.equal(ok, true, JSON.stringify(validate.errors));
    }
  });
});

describe("contract: recovery.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "recovery.schema.yaml");

  it("accepts both a resumed recovery and a refused one (ADR-042)", () => {
    const records = readFixture("recovery-records.json") as unknown[];
    assert.equal(records.length, 2);
    for (const record of records) {
      const ok = validate(record);
      assert.equal(ok, true, JSON.stringify(validate.errors));
    }
  });
});

describe("frontier contracts: negative corpus", () => {
  const ajv = buildAjv();
  const validators: Record<string, ReturnType<typeof compileContract>> = {
    "budget-ledger": compileContract(ajv, "budget-ledger.schema.yaml"),
    recovery: compileContract(ajv, "recovery.schema.yaml"),
    "scheduler-state": compileContract(ajv, "scheduler-state.schema.yaml"),
  };

  it("rejects every case in invalid-cases.json", () => {
    const cases = readFixture("invalid-cases.json") as { case: string; schema: string; doc: unknown }[];
    assert.ok(cases.length >= 4);
    for (const c of cases) {
      const validate = validators[c.schema];
      assert.ok(validate, `no validator registered for schema key: ${c.schema}`);
      const ok = validate!(c.doc);
      assert.equal(ok, false, `expected rejection for: ${c.case}`);
    }
  });
});
