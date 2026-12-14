import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
const srcDir = new URL("../src/", import.meta.url);
const sources = () => readdirSync(srcDir).filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(f, srcDir), "utf8")).join("\n");
test("addCents replaces sumCents everywhere", () => {
  assert.equal(api.addCents(1, 2, 3), 6);
  assert.equal(api.addCents(), 0);
  assert.equal("sumCents" in api, false);
  assert.doesNotMatch(sources(), /sumCents/);
  assert.equal(api.cartTotal([{ sku: "a", priceCents: 250, qty: 2 }, { sku: "b", priceCents: 100, qty: 1 }]), 600);
});
