import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
const SPRING = { code: "SPRING10", percent: 10, start: "2026-03-01", end: "2026-03-31" };
test("applies from its start date to its end date, both included", () => {
  assert.equal(api.isPromoValid(SPRING, "2026-03-01"), true);
  assert.equal(api.isPromoValid(SPRING, "2026-03-15"), true);
  assert.equal(api.isPromoValid(SPRING, "2026-03-31"), true);
});
test("does not apply the day before its start or the day after its end", () => {
  assert.equal(api.isPromoValid(SPRING, "2026-02-28"), false);
  assert.equal(api.isPromoValid(SPRING, "2026-04-01"), false);
});
test("a one-day promotion applies on that day only, across a leap day", () => {
  const leap = { code: "LEAP", percent: 5, start: "2028-02-29", end: "2028-02-29" };
  assert.equal(api.isPromoValid(leap, "2028-02-29"), true);
  assert.equal(api.isPromoValid(leap, "2028-03-01"), false);
  assert.equal(api.isPromoValid(leap, "2028-02-28"), false);
});
