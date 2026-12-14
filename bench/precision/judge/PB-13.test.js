import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("refuses a quantity that is not a positive whole number, leaving stock unchanged", () => {
  const stock = { a: 5 };
  for (const qty of [0, -5, 1.5]) assert.throws(() => api.restock(stock, "a", qty), RangeError, String(qty));
  assert.deepEqual(stock, { a: 5 });
  assert.deepEqual(api.restock(stock, "a", 2), { a: 7 });
});
