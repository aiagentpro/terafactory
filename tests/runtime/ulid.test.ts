// ULID ids for evidence and certificates (design.md §9.2, §9.5).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { newUlid } from "../../cli/src/runtime/ulid.ts";

describe("newUlid", () => {
  it("encodes time and randomness deterministically (spec example time)", () => {
    const id = newUlid({ now: () => 1469918176385, random: () => new Uint8Array(10) });
    assert.equal(id, "01ARYZ6S410000000000000000");
  });

  it("encodes all-ones randomness as the maximum random part", () => {
    assert.equal(newUlid({ now: () => 0, random: () => new Uint8Array(10).fill(255) }), "0000000000ZZZZZZZZZZZZZZZZ");
  });

  it("sorts lexicographically by time", () => {
    const a = newUlid({ now: () => 1_000 });
    const b = newUlid({ now: () => 1_001 });
    assert.ok(a < b);
    assert.match(a, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("rejects out-of-range time and wrong-size randomness", () => {
    assert.throws(() => newUlid({ now: () => -1 }), RangeError);
    assert.throws(() => newUlid({ now: () => 2 ** 48 }), RangeError);
    assert.throws(() => newUlid({ random: () => new Uint8Array(9) }), RangeError);
  });
});
