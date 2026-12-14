import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney, sumCents } from "../src/index.js";

test("formats cents as dollars", () => {
  assert.equal(formatMoney(1234), "$12.34");
  assert.equal(formatMoney(5, "GBP"), "£0.05");
});

test("refuses an unknown currency", () => {
  assert.throws(() => formatMoney(1, "XYZ"), /unknown currency/);
});

test("adds cents", () => {
  assert.equal(sumCents(1, 2, 3), 6);
  assert.equal(sumCents(), 0);
});
