// W1-CONTRACT-010 (canonical error/HALT/trace/cost/audit vocabularies).
// docs/design.md §15 row 10, §14.1-§14.3, §14.5; factory/guardrails.md §3.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readFixture(name: string): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", "errors", name);
  return JSON.parse(readFileSync(path, "utf8"));
}

function readRegisteredHaltCodes(): string[] {
  const guardrailsPath = resolve(import.meta.dirname, "..", "..", "factory", "guardrails.md");
  const text = readFileSync(guardrailsPath, "utf8");
  const section = text.slice(text.indexOf("## 3. HALT codes"), text.indexOf("## 4. Permission tiers"));
  const codes: string[] = [];
  for (const line of section.split("\n")) {
    const m = line.match(/^\|\s*`([a-z][a-z0-9_]*)`\s*\|/);
    if (m) codes.push(m[1]!);
  }
  return codes;
}

describe("contract: error.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "error.schema.yaml");

  it("accepts a core HALT code, a no-recovery HALT, and a namespaced extension code", () => {
    const envelopes = readFixture("valid-envelopes.json") as unknown[];
    assert.equal(envelopes.length, 3);
    for (const envelope of envelopes) {
      const ok = validate(envelope);
      assert.equal(ok, true, JSON.stringify(validate.errors));
    }
  });

  it("rejects every case in invalid-envelopes.json", () => {
    const cases = readFixture("invalid-envelopes.json") as { case: string; doc: unknown }[];
    assert.ok(cases.length >= 6);
    for (const c of cases) {
      const ok = validate(c.doc);
      assert.equal(ok, false, `expected rejection for: ${c.case}`);
    }
  });

  it("accepts every HALT code registered in factory/guardrails.md §3 as a failure_mode", () => {
    const codes = readRegisteredHaltCodes();
    assert.ok(codes.length >= 14, `expected at least 14 registered HALT codes, found ${codes.length}`);
    for (const code of codes) {
      const ok = validate({ ok: false, failure_mode: code, trace_id: "t1" });
      assert.equal(ok, true, `guardrails.md §3 code "${code}" was rejected by error.schema.yaml: ${JSON.stringify(validate.errors)}`);
    }
  });
});

describe("vocabulary.schema.yaml: recovery_action alignment with guardrails.md §3", () => {
  it("every recovery_action enum value is referenced by at least one guardrails.md §3 row", () => {
    const guardrailsPath = resolve(import.meta.dirname, "..", "..", "factory", "guardrails.md");
    const text = readFileSync(guardrailsPath, "utf8");
    const section = text.slice(text.indexOf("## 3. HALT codes"), text.indexOf("## 4. Permission tiers"));
    const vocabPath = resolve(import.meta.dirname, "..", "..", "factory", "schema", "contracts", "vocabulary.schema.yaml");
    const vocabText = readFileSync(vocabPath, "utf8");
    const enumLine = vocabText.match(/recovery_action:\n(?:.*\n)*?\s*enum: \[(.*)\]/);
    assert.ok(enumLine, "could not find recovery_action enum in vocabulary.schema.yaml");
    const actions = enumLine![1]!.split(",").map((s) => s.trim());
    assert.ok(actions.length >= 5);
    for (const action of actions) {
      assert.ok(section.includes(action), `recovery action "${action}" is not mentioned anywhere in guardrails.md §3`);
    }
  });
});
