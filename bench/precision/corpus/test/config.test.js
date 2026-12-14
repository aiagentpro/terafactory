import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/index.js";

test("reads currency and tax rate, with defaults", () => {
  assert.equal(loadConfig({}).currency, "USD");
  assert.equal(loadConfig({ SHOP_CURRENCY: "GBP", SHOP_TAX_RATE: "0.2" }).taxRate, 0.2);
});
