import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("rounds an exact half to the even cent", () => {
  assert.equal(api.convert(5, "USD", "EUR"), 4);
  assert.equal(api.convert(15, "USD", "EUR"), 14);
  assert.equal(api.convert(25, "USD", "EUR"), 22);
});
test("rounds other amounts to the nearest cent, always integer cents", () => {
  assert.equal(api.convert(1000, "USD", "EUR"), 900);
  assert.equal(api.convert(7, "USD", "EUR"), 6);
  for (const c of [1, 3, 99, 12345]) assert.ok(Number.isInteger(api.convert(c, "GBP", "USD")));
});
test("the same currency is unchanged", () => assert.equal(api.convert(1234, "EUR", "EUR"), 1234));
