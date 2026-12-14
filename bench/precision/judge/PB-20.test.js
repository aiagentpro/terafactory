import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("returns a new date and leaves the one passed in", () => {
  const start = new Date("2026-01-01T00:00:00Z");
  const later = api.addDays(start, 3);
  assert.equal(later.toISOString(), "2026-01-04T00:00:00.000Z");
  assert.equal(start.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.notEqual(later, start);
});
