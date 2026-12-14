import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("puts the minus sign before the symbol", () => {
  assert.equal(api.formatMoney(-500), "-$5.00");
  assert.equal(api.formatMoney(-5, "GBP"), "-£0.05");
  assert.equal(api.formatMoney(500), "$5.00");
});
