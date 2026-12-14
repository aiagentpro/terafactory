import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("ten or more units of a SKU cost 5% less, rounded half up per line", () => {
  assert.equal(api.lineTotal({ sku: "a", priceCents: 1000, qty: 10 }), 9500);
  assert.equal(api.lineTotal({ sku: "a", priceCents: 1000, qty: 9 }), 9000);
  assert.equal(api.lineTotal({ sku: "a", priceCents: 333, qty: 11 }), 3480);
});
test("an order's total is always its cart's total", () => {
  const items = [{ sku: "a", priceCents: 333, qty: 11 }, { sku: "b", priceCents: 250, qty: 2 }];
  assert.equal(api.cartTotal(items), 3980);
  assert.equal(api.orderTotal(api.placeOrder(items, "2026-03-01")), api.cartTotal(items));
});
