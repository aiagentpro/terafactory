import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
const srcDir = new URL("../src/", import.meta.url);
const sources = () => readdirSync(srcDir).filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(f, srcDir), "utf8")).join("\n");
test("the setting is ignored and gone from the source", () => {
  const config = api.loadConfig({ SHOP_LEGACY_MODE: "1" });
  assert.equal("legacyMode" in config, false);
  assert.doesNotMatch(sources(), /SHOP_LEGACY_MODE|legacyMode/);
});
test("currency and tax rate are read as before", () => {
  assert.deepEqual([api.loadConfig({ SHOP_CURRENCY: "GBP", SHOP_TAX_RATE: "0.2" }).currency, api.loadConfig({ SHOP_TAX_RATE: "0.2" }).taxRate], ["GBP", 0.2]);
});
