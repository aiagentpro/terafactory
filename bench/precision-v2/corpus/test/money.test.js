import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMoney, sumCents } from "../src/money.js";
test("formats dollars", () => assert.equal(formatMoney(1234), "$12.34"));
test("sums cents", () => assert.equal(sumCents(1, 2, 3), 6));
