import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as api from "../src/index.js";
test("legacyFormat is gone from the API and the source", () => {
  assert.equal("legacyFormat" in api, false);
  for (const f of readdirSync("src")) assert.doesNotMatch(readFileSync(`src/${f}`, "utf8"), /legacyFormat/, f);
});
test("the bank's CSV is written exactly as before", () => {
  assert.equal(api.exportOrders([{ id: "o1", items: [{ sku: "a", priceCents: 1234, qty: 1 }] }, { id: "o2", items: [{ sku: "b", priceCents: 5, qty: 1 }] }]), "id,total\no1,USD 12.34\no2,USD 0.05");
});
