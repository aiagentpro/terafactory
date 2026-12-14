import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("taxes the cart total, rounded half up to cents", () => {
  assert.equal(api.cartTax([{ sku: "a", priceCents: 1000, qty: 1 }], 0.2), 200);
  assert.equal(api.cartTax([{ sku: "a", priceCents: 25, qty: 1 }], 0.1), 3);
  assert.equal(api.cartTax([{ sku: "a", priceCents: 333, qty: 3 }], 0.075), 75);
  assert.ok(Number.isInteger(api.cartTax([{ sku: "a", priceCents: 199, qty: 7 }], 0.0825)));
});
test("an empty cart has no tax, and a negative rate is refused", () => {
  assert.equal(api.cartTax([], 0.2), 0);
  assert.throws(() => api.cartTax([{ sku: "a", priceCents: 100, qty: 1 }], -0.1), RangeError);
});
