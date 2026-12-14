import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("rounds the discounted total half up to whole cents", () => {
  assert.equal(api.applyDiscount(999, 15), 849);
  assert.equal(api.applyDiscount(1000, 10), 900);
  assert.equal(api.applyDiscount(5, 50), 3);
});
test("never goes below zero, and refuses a negative percentage", () => {
  assert.equal(api.applyDiscount(1000, 150), 0);
  assert.throws(() => api.applyDiscount(1000, -5), RangeError);
});
