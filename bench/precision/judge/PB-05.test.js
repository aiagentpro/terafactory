import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("takes stock without changing the original", () => {
  const stock = { a: 5 };
  assert.deepEqual(api.reserve(stock, "a", 2), { a: 3 });
  assert.deepEqual(stock, { a: 5 });
});
test("refuses more than is available, saying what and how many", () => {
  assert.throws(() => api.reserve({ a: 1 }, "a", 2), (e) => e instanceof api.InsufficientStockError && e.sku === "a" && e.available === 1);
  assert.throws(() => api.reserve({}, "b", 1), (e) => e instanceof api.InsufficientStockError && e.sku === "b" && e.available === 0);
});
