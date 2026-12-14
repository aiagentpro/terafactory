import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const d = (s) => new Date(`${s}T12:00:00Z`);
test("counts weekdays from start inclusive to end exclusive", () => {
  assert.equal(api.businessDaysBetween(d("2026-01-05"), d("2026-01-12")), 5);
  assert.equal(api.businessDaysBetween(d("2026-01-02"), d("2026-01-06")), 2);
  assert.equal(api.businessDaysBetween(d("2026-01-03"), d("2026-01-05")), 0);
});
test("is zero when end is not after start, and changes neither date", () => {
  const a = d("2026-01-12");
  const b = d("2026-01-05");
  assert.equal(api.businessDaysBetween(a, b), 0);
  assert.equal(api.businessDaysBetween(a, a), 0);
  assert.equal(a.toISOString(), "2026-01-12T12:00:00.000Z");
  assert.equal(b.toISOString(), "2026-01-05T12:00:00.000Z");
});
