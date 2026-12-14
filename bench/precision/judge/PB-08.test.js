import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("combines skus, adding quantities, first price and first-appearance order", () => {
  const a = [{ sku: "x", priceCents: 100, qty: 1 }, { sku: "y", priceCents: 50, qty: 2 }];
  const b = [{ sku: "z", priceCents: 10, qty: 1 }, { sku: "x", priceCents: 999, qty: 3 }];
  assert.deepEqual(api.mergeCarts(a, b), [{ sku: "x", priceCents: 100, qty: 4 }, { sku: "y", priceCents: 50, qty: 2 }, { sku: "z", priceCents: 10, qty: 1 }]);
  assert.deepEqual(a, [{ sku: "x", priceCents: 100, qty: 1 }, { sku: "y", priceCents: 50, qty: 2 }]);
  assert.deepEqual(b, [{ sku: "z", priceCents: 10, qty: 1 }, { sku: "x", priceCents: 999, qty: 3 }]);
});
