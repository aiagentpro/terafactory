// W1-CONTRACT-007 (pack manifest, oracle, registry). docs/design.md
// §15 row 7, §12.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readFixture(...parts: string[]): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", "packs", ...parts);
  const raw = readFileSync(path, "utf8");
  return path.endsWith(".json") ? JSON.parse(raw) : parseYaml(raw);
}

describe("contract: pack.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "pack.schema.yaml");

  it("accepts the synthetic-pack fixture manifest", () => {
    const pack = readFixture("synthetic-pack", "pack.yaml");
    const ok = validate(pack);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("contract: pack-registry.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "pack-registry.schema.yaml");

  it("accepts a signed registry index with pinned digests", () => {
    const index = readFixture("registry-index.json");
    const ok = validate(index);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("pack contracts: negative corpus", () => {
  const ajv = buildAjv();
  const validators: Record<string, ReturnType<typeof compileContract>> = {
    pack: compileContract(ajv, "pack.schema.yaml"),
    "pack-registry": compileContract(ajv, "pack-registry.schema.yaml"),
  };

  it("rejects a bare network:* wildcard permission (FR-PACK-02) and every other invalid case", () => {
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
