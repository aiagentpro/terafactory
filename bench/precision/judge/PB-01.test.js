import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("formats euros with a comma and the sign after", () => {
  assert.equal(api.formatMoney(1234, "EUR"), "12,34 €");
  assert.equal(api.formatMoney(5, "EUR"), "0,05 €");
});
test("keeps dollars and pounds as they were", () => {
  assert.equal(api.formatMoney(1234), "$12.34");
  assert.equal(api.formatMoney(1234, "GBP"), "£12.34");
});
