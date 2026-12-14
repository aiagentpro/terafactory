import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays } from "../src/index.js";

test("adds days", () => {
  assert.equal(addDays(new Date("2026-01-01T00:00:00Z"), 3).toISOString(), "2026-01-04T00:00:00.000Z");
});
