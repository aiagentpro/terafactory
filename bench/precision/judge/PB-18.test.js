import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
test("returns a frozen config that shares nothing", () => {
  const a = api.loadConfig({});
  assert.ok(Object.isFrozen(a));
  assert.throws(() => { "use strict"; a.currency = "GBP"; }, TypeError);
  const b = api.loadConfig({});
  assert.notEqual(a, b);
  assert.equal(api.loadConfig({}).currency, "USD");
});
