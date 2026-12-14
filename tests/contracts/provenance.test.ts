// W1-CONTRACT-012 (provenance, routing decision, telemetry, runner
// interface). docs/design.md §15 row 12, §9.10, §11.7-§11.8.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { buildAjv, compileContract } from "./ajv-helper.ts";

function readJson(...parts: string[]): unknown {
  const path = resolve(import.meta.dirname, "..", "fixtures", "contracts", ...parts);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("contract: provenance.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "provenance.schema.yaml");

  it("accepts complete, partial and unknown completeness records (§9.10)", () => {
    const cases = readJson("provenance", "records.json") as { case: string; record: unknown }[];
    assert.equal(cases.length, 3);
    for (const c of cases) {
      const ok = validate(c.record);
      assert.equal(ok, true, `${c.case}: ${JSON.stringify(validate.errors)}`);
    }
  });
});

describe("contract: routing-decision.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "routing-decision.schema.yaml");

  it("accepts a clear winner and a policy-order tiebreak (FR-ROUTE-01..02)", () => {
    const decisions = readJson("routing", "decisions.json") as { candidates: string[]; choice: string; scores: Record<string, unknown> }[];
    assert.equal(decisions.length, 2);
    for (const decision of decisions) {
      const ok = validate(decision);
      assert.equal(ok, true, JSON.stringify(validate.errors));
      assert.ok(decision.candidates.includes(decision.choice), "choice must be one of the scored candidates");
      for (const candidate of decision.candidates) {
        assert.ok(candidate in decision.scores, `candidate ${candidate} has no score entry`);
      }
    }
  });

  it("is replayable: the same scores and window reproduce the same choice (NFR-DETERMINISM-01)", () => {
    const decisions = readJson("routing", "decisions.json") as { scores: Record<string, { score: number }>; choice: string; tie_broken_by_policy_order: boolean; candidates: string[] }[];
    for (const decision of decisions) {
      const best = Math.max(...Object.values(decision.scores).map((s) => s.score));
      const winners = decision.candidates.filter((c) => decision.scores[c]!.score === best);
      if (winners.length > 1) {
        assert.equal(decision.tie_broken_by_policy_order, true, "a multi-way tie must be recorded as policy-order-broken");
      }
      assert.ok(winners.includes(decision.choice), "recomputing argmax over the recorded scores must reproduce the recorded choice");
    }
  });
});

describe("contract: telemetry.schema.yaml", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "telemetry.schema.yaml");

  it("accepts an aggregate export keyed by ticket class and agent only", () => {
    const doc = {
      schema_version: 1,
      window: { since: "2026-08-26T00:00:00Z", until: "2026-09-25T00:00:00Z" },
      statistics: [
        { ticket_class: "small-fix", agent: "codex", sample_size: 42, pass_rate: 0.91, mean_attempts: 1.4, cost_per_certified_usd: 0.6 },
      ],
    };
    const ok = validate(doc);
    assert.equal(ok, true, JSON.stringify(validate.errors));
  });
});

describe("provenance/routing/telemetry: negative corpus", () => {
  const ajv = buildAjv();
  const validators: Record<string, ReturnType<typeof compileContract>> = {
    provenance: compileContract(ajv, "provenance.schema.yaml"),
    "routing-decision": compileContract(ajv, "routing-decision.schema.yaml"),
    telemetry: compileContract(ajv, "telemetry.schema.yaml"),
  };

  it("rejects a telemetry field that isn't ticket-class/agent-shaped and every other invalid case", () => {
    const cases = readJson("provenance", "invalid-cases.json") as { case: string; schema: string; doc: unknown }[];
    assert.ok(cases.length >= 4);
    for (const c of cases) {
      const validate = validators[c.schema];
      assert.ok(validate, `no validator registered for schema key: ${c.schema}`);
      const ok = validate!(c.doc);
      assert.equal(ok, false, `expected rejection for: ${c.case}`);
    }
  });
});

describe("runner conformance fixture", () => {
  const ajv = buildAjv();
  const validate = compileContract(ajv, "provenance.schema.yaml");

  it("produces an identically-shaped provenance.runner block for every runner kind", () => {
    const runners = readJson("runner", "conformance.json") as { kind: string }[];
    assert.equal(runners.length, 5);
    for (const runner of runners) {
      const ok = validate({
        schema_version: 1,
        provenance_id: "p1",
        unit_id: "u1",
        attempt_no: 1,
        run_id: "r1",
        trace_id: "t1",
        completeness: "complete",
        runner,
        execution: { tool_calls: { count: 0, blocked_by_policy: 0 }, files_written: [], commits: [], cost: { tokens_in: 0, tokens_out: 0, usd: 0, duration_ms: 0 } },
      });
      assert.equal(ok, true, `runner kind ${runner.kind}: ${JSON.stringify(validate.errors)}`);
    }
  });
});

describe("cli/src/runtime/runner/CONTRACT.md", () => {
  it("exists and documents the Runner interface", () => {
    const path = resolve(import.meta.dirname, "..", "..", "cli", "src", "runtime", "runner", "CONTRACT.md");
    assert.ok(existsSync(path));
    const text = readFileSync(path, "utf8");
    for (const method of ["prepare(", "run(", "collect(", "cancel(", "destroy("]) {
      assert.ok(text.includes(method), `CONTRACT.md is missing the ${method} method`);
    }
  });
});
