import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("cheapest first, ties by name then SKU, without changing the list", () => {
  const products = deepFreeze([
    { sku: "T-2", name: "Tee", priceCents: 1500 },
    { sku: "M-1", name: "Mug", priceCents: 900 },
    { sku: "C-1", name: "Cap", priceCents: 1500 },
    { sku: "T-1", name: "Tee", priceCents: 1500 },
  ]);
  assert.deepEqual(api.sortProducts(products).map((p) => p.sku), ["M-1", "C-1", "T-1", "T-2"]);
  assert.equal(products[0].sku, "T-2");
});
