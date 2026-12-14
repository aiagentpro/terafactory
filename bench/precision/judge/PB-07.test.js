import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("parses typed dollar amounts to cents", () => {
  assert.equal(api.parseMoney("$1,234.50"), 123450);
  assert.equal(api.parseMoney("12"), 1200);
  assert.equal(api.parseMoney("0.5"), 50);
  assert.equal(api.parseMoney("-$3.10"), -310);
});
test("refuses what is not an amount", () => {
  assert.throws(() => api.parseMoney("abc"), TypeError);
  assert.throws(() => api.parseMoney("1.234"), TypeError);
});
