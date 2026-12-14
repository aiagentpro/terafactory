// W1-CONTRACT-005 (harness client result). docs/design.md §15 row 5;
// interface: cli/src/harness/CONTRACT.md.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readFixture(name: string): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", "harness", name);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("contract: harness-result.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "harness-result.schema.yaml");

  it("accepts every fixture in valid-results.json", () => {
    const results = readFixture("valid-results.json") as unknown[];
    assert.ok(results.length >= 3);
    for (const result of results) {
      const ok = validate(result);
      assert.equal(ok, true, JSON.stringify(validate.errors));
    }
  });

  it("rejects every fixture in invalid-results.json", () => {
    const cases = readFixture("invalid-results.json") as { case: string; result: unknown }[];
    assert.ok(cases.length >= 4);
    for (const c of cases) {
      const ok = validate(c.result);
      assert.equal(ok, false, `expected rejection for: ${c.case}`);
    }
  });

  it("restricts agent to the closed vocabulary, never a free-form string (FR-EXEC-02)", () => {
    const ok = validate({
      exit_code: 0,
      terminal_state: "completed",
      session_id: "s1",
      agent: "some-unvetted-fork",
      cost: { tokens_in: 1, tokens_out: 1, usd: 0 },
      duration_ms: 1,
      files_written: [],
    });
    assert.equal(ok, false);
  });
});
