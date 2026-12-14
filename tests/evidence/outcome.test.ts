// W2-CERT-003, FR-VERIFY-03, design.md §9.1 — exactly four gate
// outcomes; CONDITIONAL_PASS and SKIP never reappear.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { GATE_OUTCOMES, isGateOutcome } from "../../cli/src/evidence/outcome.ts";
import { BOOTSTRAP_OUTCOMES } from "../../cli/src/bootstrap/types.ts";
import { runGate } from "../../cli/src/evidence/gate.ts";
import { contractValidator } from "../../cli/src/schema/contracts.ts";
import type { GateOutcome } from "../../cli/src/types/generated/vocabulary.ts";
import { TREE, draft, newStore, tempRepo } from "./helpers.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const CONTRACTS = join(REPO, "factory", "schema", "contracts");
const RETIRED = ["CONDITIONAL_PASS", "SKIP", "SKIPPED", "WARN"];

function walk(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const abs = join(dir, entry);
    return statSync(abs).isDirectory() ? walk(abs, keep) : keep(entry) ? [abs] : [];
  });
}

describe("the gate outcome vocabulary", () => {
  it("GATE_OUTCOMES is exactly vocabulary.schema.yaml's gate_outcome enum", () => {
    const vocab = parseYaml(readFileSync(join(CONTRACTS, "vocabulary.schema.yaml"), "utf8")) as { $defs: { gate_outcome: { enum: string[] } } };
    assert.deepEqual([...GATE_OUTCOMES], vocab.$defs.gate_outcome.enum);
  });

  it("BOOTSTRAP_OUTCOMES is exactly vocabulary.schema.yaml's bootstrap_outcome enum, and shares no value with the gate's", () => {
    const vocab = parseYaml(readFileSync(join(CONTRACTS, "vocabulary.schema.yaml"), "utf8")) as { $defs: { bootstrap_outcome: { enum: string[] } } };
    assert.deepEqual([...BOOTSTRAP_OUTCOMES], vocab.$defs.bootstrap_outcome.enum);
    assert.ok(BOOTSTRAP_OUTCOMES.every((o) => !isGateOutcome(o)));
  });

  it("accepts only the four outcomes, case-sensitively", () => {
    for (const ok of GATE_OUTCOMES) assert.equal(isGateOutcome(ok), true);
    for (const bad of [...RETIRED, "pass", "Pass", "", null, undefined, 1]) assert.equal(isGateOutcome(bad), false);
  });

  it("every contract field named `outcome` on a gate result refs gate_outcome", () => {
    const offenders: string[] = [];
    const visit = (node: unknown, file: string, path: string): void => {
      if (node === null || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        const here = `${path}/${key}`;
        if (key === "outcome" && path.endsWith("/properties")) {
          const ref = (value as { $ref?: string }).$ref ?? "";
          // An operation's or an index's result names its own vocabulary on the field, and is never a gate's verdict.
          if (((value as { $comment?: string }).$comment ?? "").startsWith("own vocabulary")) continue;
          // A bootstrap's outcome is its own vocabulary (ADR-086), never a gate's; nothing else may use it.
          const bootstrap = /(^|\/)bootstrap-[a-z-]+\.schema\.yaml$/.test(file) && ref.endsWith("#/$defs/bootstrap_outcome");
          if (!ref.endsWith("#/$defs/gate_outcome") && !bootstrap) offenders.push(`${file}${here}`);
        }
        visit(value, file, here);
      }
    };
    for (const file of walk(CONTRACTS, (n) => n.endsWith(".schema.yaml"))) {
      // An operator action's outcome is the action's result, not a gate outcome.
      if (file.endsWith("operator-action.schema.yaml")) continue;
      visit(parseYaml(readFileSync(file, "utf8")), file.slice(CONTRACTS.length + 1), "");
    }
    assert.deepEqual(offenders, []);
  });

  it("the evidence, gate.finished and certificate contracts reject every retired outcome", () => {
    const v = contractValidator();
    const record = { ...draft(), schema_version: 1, evidence_id: "e1", content_hash: "sha256:x" };
    const check = { gate_id: "g", evidence_id: "e1", evidence_digest: "sha256:x" };
    for (const outcome of RETIRED) {
      assert.equal(v.check("evidence-record.schema.yaml", { ...record, outcome }).ok, false, `evidence accepted ${outcome}`);
      assert.equal(v.check("events/gate-finished.schema.yaml", { gate_id: "g", evidence_id: "e1", outcome }).ok, false);
      assert.equal(v.check("certificate.schema.yaml#/$defs/check_result", { ...check, outcome }).ok, false);
    }
  });

  it("no shipped source or schema reintroduces a retired outcome literal", () => {
    const files = [
      ...walk(join(REPO, "cli", "src"), (n) => n.endsWith(".ts")),
      ...walk(join(REPO, "factory"), (n) => /\.(ya?ml|sh|md|json)$/.test(n)),
    ];
    const literal = new RegExp(`["'](?:${RETIRED.join("|")})["']|\\b(?:enum:.*\\b(?:CONDITIONAL_PASS|SKIP)\\b)`);
    const offenders = files.filter((f) => literal.test(readFileSync(f, "utf8"))).map((f) => f.slice(REPO.length + 1));
    assert.deepEqual(offenders, []);
  });
});

describe("runGate narrows a gate's answer to the vocabulary", () => {
  const context = (({ outcome: _o, started_at: _s, finished_at: _f, ...rest }) => rest)(draft());

  for (const outcome of GATE_OUTCOMES) {
    it(`records ${outcome} as returned`, async () => {
      const repo = tempRepo();
      const record = await runGate(newStore(repo), context, async () => ({ outcome }));
      assert.equal(record.outcome, outcome);
      rmSync(repo, { recursive: true, force: true });
    });
  }

  for (const retired of RETIRED) {
    it(`records a gate answering ${retired} as INCONCLUSIVE, never PASS`, async () => {
      const repo = tempRepo();
      const store = newStore(repo);
      const record = await runGate(store, context, async () => ({ outcome: retired as GateOutcome }));
      assert.equal(record.outcome, "INCONCLUSIVE");
      assert.match(String(record.summary?.error), new RegExp(retired));
      const stored = store.lookupGate(TREE, context.gate_id);
      assert.equal(stored.state === "recorded" && stored.valid[0]!.outcome, "INCONCLUSIVE");
      rmSync(repo, { recursive: true, force: true });
    });
  }
});
