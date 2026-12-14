// W1-CONTRACT-008 (read model, export sidecar; API surface reviewed
// separately as docs/api/floor.openapi.yaml). docs/design.md §15 row 8,
// §8.4-§8.6, §13.5.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readFixture(name: string): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", "readmodel", name);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("contract: factory-state.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "factory-state.schema.yaml");

  it("accepts a full read-model fold with a run, a unit, wip and throughput", () => {
    const state = readFixture("factory-state.json");
    const ok = validate(state);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("contract: export.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "export.schema.yaml");

  it("accepts an auditor-audience export sidecar with a bound certificate (FR-FLOOR-05)", () => {
    const sidecar = readFixture("export-sidecar.json");
    const ok = validate(sidecar);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("readmodel contracts: negative corpus", () => {
  const ajv = buildAjv();
  const validators: Record<string, ReturnType<typeof compileContract>> = {
    "factory-state": compileContract(ajv, "factory-state.schema.yaml"),
    export: compileContract(ajv, "export.schema.yaml"),
  };

  it("rejects every case in invalid-cases.json", () => {
    const cases = readFixture("invalid-cases.json") as { case: string; schema: string; doc: unknown }[];
    assert.ok(cases.length >= 3);
    for (const c of cases) {
      const validate = validators[c.schema];
      assert.ok(validate, `no validator registered for schema key: ${c.schema}`);
      const ok = validate!(c.doc);
      assert.equal(ok, false, `expected rejection for: ${c.case}`);
    }
  });
});

describe("docs/api/floor.openapi.yaml", () => {
  it("parses as YAML and declares every §8.6 route", () => {
    const path = resolve(import.meta.dirname, "..", "..", "docs", "api", "floor.openapi.yaml");
    const doc = parseYaml(readFileSync(path, "utf8")) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(doc.openapi, "3.1.0");
    const expected = [
      "/api/runs",
      "/api/runs/{run_id}",
      "/api/runs/{run_id}/events",
      "/api/runs/{run_id}/stream",
      "/api/units/{unit_id}",
      "/api/units/{unit_id}/evidence/{evidence_id}",
      "/api/certificates/{certificate_id}",
      "/api/actions/intake",
      "/api/actions/stop",
      "/api/actions/recover",
      "/api/actions/export",
      "/api/me",
    ];
    for (const route of expected) {
      assert.ok(route in doc.paths, `missing route: ${route}`);
    }
  });
});
