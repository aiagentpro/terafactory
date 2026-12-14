import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("refuses an unknown currency with the documented error", () => {
  assert.throws(() => api.formatMoney(100, "JPY"), (e) => e instanceof RangeError && e.message === "Unknown currency: JPY");
});
test("formats supported currencies as before", () => {
  assert.equal(api.formatMoney(1234), "$12.34");
  assert.equal(api.formatMoney(500, "GBP"), "£5.00");
});
