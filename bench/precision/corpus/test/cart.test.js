import { test } from "node:test";
import assert from "node:assert/strict";
import { cartTotal, applyDiscount } from "../src/index.js";

test("totals price times quantity", () => {
  assert.equal(cartTotal([{ sku: "a", priceCents: 250, qty: 2 }, { sku: "b", priceCents: 100, qty: 1 }]), 600);
  assert.equal(cartTotal([]), 0);
});

test("takes a whole-number percentage off", () => {
  assert.equal(applyDiscount(1000, 10), 900);
});
