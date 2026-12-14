// (H10, FR-ROUTE-01): the routing-lift benchmark. The published report
// (docs/benchmarks/routing-lift.md) is what running the reference corpus
// through the real loop produces today, byte for byte, so the number it
// states is reproducible; and on a small corpus harness: auto certifies more
// than the fixed default, having first let each agent earn a record on each
// kind of work (exploration).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { REFERENCE_CORPUS, renderReport, runRoutingLift } from "../../scripts/bench-routing-lift.ts";
import { REPO_ROOT } from "../examples/fixture-repo.ts";

describe("the routing-lift benchmark (KT-95)", () => {
  it("routing explores each kind of work, then moves the work the default agent cannot finish to the other", async () => {
    const [fixed, other, auto] = await runRoutingLift({ ...REFERENCE_CORPUS, perKind: 3 });
    assert.deepEqual([fixed!.certified, fixed!.costPerCertified], [6, 0.6]);
    assert.deepEqual([other!.certified, other!.costPerCertified], [9, 0.8]);
    assert.deepEqual([auto!.certified, auto!.costPerCertified, auto!.byAgent], [7, 0.686, { codex: 12, "claude-code": 3 }]);
  });

  it("publishes exactly what the reference corpus produces", async () => {
    const published = readFileSync(join(REPO_ROOT, "docs", "benchmarks", "routing-lift.md"), "utf8");
    assert.equal(renderReport(REFERENCE_CORPUS, await runRoutingLift(REFERENCE_CORPUS)), published, "regenerate with npm run bench:routing");
    assert.match(published, /The agents are \*\*scripted\*\*/, "the report says what it does not measure");
  });
});
