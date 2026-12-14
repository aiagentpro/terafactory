// A proof the known-good solution fails is the inspector's defect (ACQA-12).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { Inspection } from "../../cli/src/loop/inspection.ts";
import { proofsAgainstSolution } from "../../cli/src/loop/proof-validity.ts";

function fixture(): { checkout: string; inspection: Inspection } {
  const root = mkdtempSync(join(tmpdir(), "tera-proof-validity-"));
  const checkout = join(root, "solution");
  const filesDir = join(root, "files");
  mkdirSync(join(checkout, "docs"), { recursive: true });
  mkdirSync(join(filesDir, "holdout"), { recursive: true });
  writeFileSync(join(checkout, "docs", "guide.md"), "# Guide\n");
  // AC-1 asks for the file the change made; AC-2 requires a name nobody gave.
  writeFileSync(join(filesDir, "holdout", "AC-1.test.sh"), "test -f docs/guide.md\n");
  writeFileSync(join(filesDir, "holdout", "AC-2.test.sh"), "test -f docs/technical.md || { echo 'expected docs/technical.md, found nothing'; exit 1; }\n");
  const inspection: Inspection = { kind: "written", filesDir, tests: { "AC-1": "holdout/AC-1.test.sh", "AC-2": "holdout/AC-2.test.sh" }, criteria: [], drafted: false };
  return { checkout, inspection };
}

describe("proofsAgainstSolution", () => {
  it("names the proofs a correct solution fails, with what they said", () => {
    const { checkout, inspection } = fixture();
    const result = proofsAgainstSolution(inspection, checkout, ["sh", "{file}"]);
    assert.deepEqual(result.invalid, ["AC-2"]);
    assert.equal(result.verdicts.find((v) => v.ac_id === "AC-1")?.outcome, "valid");
    assert.match(result.verdicts.find((v) => v.ac_id === "AC-2")?.observed ?? "", /expected docs\/technical\.md, found nothing/);
  });

  it("leaves the solution's tree as it found it, and says nothing for an inspection that wrote no proofs", () => {
    const { checkout, inspection } = fixture();
    proofsAgainstSolution(inspection, checkout, ["sh", "{file}"]);
    assert.deepEqual(proofsAgainstSolution({ kind: "failed", failure_mode: "inspection.session_failed", detail: "x" }, checkout, ["sh", "{file}"]), { verdicts: [], invalid: [] });
    assert.equal(proofsAgainstSolution(inspection, checkout, ["sh", "{file}"]).verdicts.length, 2, "the same result again: nothing was left behind");
  });
});
