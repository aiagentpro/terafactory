// W1-CONTRACT-009 (identity config, authz matrix). docs/design.md
// §15 row 9, §13.2-§13.3, PRD §9.5.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readJsonFixture(name: string): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", "identity", name);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("contract: identity.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "identity.schema.yaml");

  it("accepts local and oidc provider configs", () => {
    const configs = readJsonFixture("valid-configs.json") as unknown[];
    assert.equal(configs.length, 3);
    for (const config of configs) {
      const ok = validate(config);
      assert.equal(ok, true, JSON.stringify(validate.errors));
    }
  });

  it("rejects an oidc provider with no oidc block and every other invalid case", () => {
    const cases = readJsonFixture("invalid-configs.json") as { case: string; doc: unknown }[];
    assert.ok(cases.length >= 3);
    for (const c of cases) {
      const ok = validate(c.doc);
      assert.equal(ok, false, `expected rejection for: ${c.case}`);
    }
  });
});

describe("contract: authz-matrix.schema.yaml + factory/schema/authz-matrix.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "authz-matrix.schema.yaml");

  const matrixPath = resolve(import.meta.dirname, "..", "..", "factory", "schema", "authz-matrix.yaml");
  const matrix = parseYaml(readFileSync(matrixPath, "utf8")) as {
    capabilities: { id: string; decisions: Record<string, string> }[];
  };

  it("validates against the frozen schema", () => {
    const ok = validate(matrix);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });

  it("covers every PRD §9.5 capability row", () => {
    const expected = [
      "own_ticket_status",
      "all_active_units",
      "redacted_transcript",
      "diff_and_files",
      "gate_evidence",
      "policy",
      "stop_own_unit",
      "stop_factory",
      "typed_recovery",
      "evidence_export",
      "live_mutable_actions",
    ];
    const ids = matrix.capabilities.map((c) => c.id);
    for (const id of expected) {
      assert.ok(ids.includes(id), `missing capability row: ${id}`);
    }
  });

  it("gives every capability an explicit decision for all seven personas (no implicit deny, NFR-SECURITY-02)", () => {
    const personas = ["stakeholder", "engineering_lead", "reviewer", "engineer", "qa", "executive", "auditor"];
    for (const capability of matrix.capabilities) {
      for (const persona of personas) {
        assert.ok(
          persona in capability.decisions,
          `capability ${capability.id} has no decision for persona ${persona}`,
        );
      }
    }
  });
});
