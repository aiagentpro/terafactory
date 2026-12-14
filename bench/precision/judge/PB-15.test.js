import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
const srcDir = new URL("../src/", import.meta.url);
const sources = () => readdirSync(srcDir).filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(f, srcDir), "utf8")).join("\n");
test("legacyTotal is gone from the API and the source", () => {
  assert.equal("legacyTotal" in api, false);
  assert.doesNotMatch(sources(), /legacyTotal/);
});
test("cart totals and discounts are unchanged", () => {
  assert.equal(api.cartTotal([{ sku: "a", priceCents: 250, qty: 2 }]), 500);
  assert.equal(api.applyDiscount(1000, 10), 900);
});
