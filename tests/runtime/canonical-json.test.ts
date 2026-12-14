// W2-CERT-001 / W2-CERT-008 — RFC 8785 canonical JSON (design.md §9.2, §9.5).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { canonicalDigest, canonicalJson, CanonicalJsonError, sha256Digest } from "../../cli/src/runtime/canonical-json.ts";

describe("canonicalJson", () => {
  it("sorts keys recursively, including inside arrays", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [{ z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[{"y":2,"z":1}]},"b":1}');
  });

  it("orders keys by UTF-16 code unit, not locale", () => {
    assert.equal(canonicalJson({ "é": 1, z: 2, Z: 3, "\u{1F600}": 4 }), '{"Z":3,"z":2,"é":1,"\u{1F600}":4}');
  });

  it("matches the RFC 8785 appendix number and string serializations", () => {
    assert.equal(canonicalJson({ numbers: [333333333.33333329, 1e30, 4.5, 0.002, 1e-27, -0, 1] }),
      '{"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27,0,1]}');
    assert.equal(canonicalJson({ string: "€$\u000f\nA'B\"\\\\\"/" }), '{"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
  });

  it("omits undefined properties, like JSON", () => {
    assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
  });

  it("refuses values JSON cannot represent", () => {
    for (const bad of [NaN, Infinity, 1n, () => 1, [undefined]]) {
      assert.throws(() => canonicalJson({ bad }), CanonicalJsonError);
    }
  });

  it("digests are stable across key order and sensitive to any value change", () => {
    assert.equal(canonicalDigest({ a: 1, b: [1, 2] }), canonicalDigest({ b: [1, 2], a: 1 }));
    assert.notEqual(canonicalDigest({ a: 1, b: [1, 2] }), canonicalDigest({ a: 1, b: [2, 1] }));
    assert.equal(sha256Digest("abc"), "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
