// Two failures are the same when only what changes between runs differs (ACQA-12).

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { failureSignature } from "../../cli/src/loop/failure-signature.ts";

describe("failureSignature", () => {
  it("ignores durations, ids, temporary paths and line numbers", () => {
    const a = failureSignature(["holdout.acceptance"], "AC-1: expected a guide, found nothing in /private/tmp/x1/work (took 1.2s) at server.py:1297 run 0xdeadbeef");
    const b = failureSignature(["holdout.acceptance"], "AC-1: expected a guide, found nothing in /private/tmp/y2/work (took 9.8s) at server.py:1301 run 0xcafef00d");
    assert.equal(a, b);
  });

  it("tells different failures, and different gates, apart", () => {
    const base = failureSignature(["holdout.acceptance"], "AC-1: expected 3, found 2");
    assert.notEqual(base, failureSignature(["holdout.acceptance"], "AC-2: expected 'ok', found 'err'"));
    assert.notEqual(base, failureSignature(["command.unit"], "AC-1: expected 3, found 2"));
    assert.equal(failureSignature(["b", "a"], "x"), failureSignature(["a", "b"], "x"), "the order of gates does not matter");
  });
});
