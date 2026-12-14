// (ADR-092): an attempt's checks, test integrity and the inspector's
// holdout proofs run at once, each in its own checkout, so an attempt waits
// for the slowest of them, not their sum; the verdict is the same as in turn.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { combineSteps, concurrentSteps } from "../../cli/src/loop/verify.ts";
import type { VerifyOutcome } from "../../cli/src/loop/run-until-merged.ts";

describe("an attempt's verification steps (KT-467)", () => {
  it("runs the checks in turn, test integrity after them, as their records are read", async () => {
    const order: string[] = [];
    const run = combineSteps([async () => { await new Promise((r) => setImmediate(r)); order.push("checks"); return { kind: "passed" }; }, async () => { order.push("integrity"); return { kind: "passed" }; }])!;
    await run(1);
    assert.deepEqual(order, ["checks", "integrity"]);
  });

  it("starts every concurrent step before any finishes", async () => {
    let releaseFirst!: () => void;
    const firstMayEnd = new Promise<void>((r) => { releaseFirst = r; });
    const started: string[] = [];
    const run = concurrentSteps([
      async () => { started.push("checks"); await firstMayEnd; return { kind: "passed" }; },
      async () => { started.push("holdout"); releaseFirst(); return { kind: "passed" }; },
    ])!;
    assert.deepEqual(await run(1), { kind: "passed" }, "the holdout step ran while the checks were still running: in turn, this would never end");
    assert.deepEqual(started, ["checks", "holdout"]);
  });

  it("gives every failure's feedback in the steps' order, whichever finished first", async () => {
    const slow = new Promise<VerifyOutcome>((r) => setImmediate(() => r({ kind: "failed", feedback: "command.unit failed", gates: ["command.unit"] })));
    const run = concurrentSteps([() => slow, async () => ({ kind: "failed", feedback: "holdout failed", gates: ["holdout.acceptance"] })])!;
    assert.deepEqual(await run(1), { kind: "failed", feedback: "command.unit failed\n\nholdout failed", gates: ["command.unit", "holdout.acceptance"] });
  });
});
