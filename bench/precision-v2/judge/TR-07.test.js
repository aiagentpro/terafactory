import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("US orders of 50.00 or more ship free", () => {
  assert.equal(api.shippingCost(5000, "US"), 0);
  assert.equal(api.shippingCost(12000, "US"), 0);
  assert.equal(api.shippingCost(4999, "US"), 499);
});
test("shipping outside the US does not change", () => {
  assert.equal(api.shippingCost(10000, "DE"), 1499);
  assert.equal(api.shippingCost(100, "DE"), 1499);
});
