import { test } from "node:test";
import assert from "node:assert/strict";
import { restock } from "../src/index.js";

test("adds stock without changing the original", () => {
  const stock = { a: 1 };
  assert.deepEqual(restock(stock, "a", 2), { a: 3 });
  assert.deepEqual(restock(stock, "b", 1), { a: 1, b: 1 });
  assert.deepEqual(stock, { a: 1 });
});
