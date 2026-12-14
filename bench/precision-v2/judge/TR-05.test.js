import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("discounts each line, rounded half up to integer cents", () => {
  const items = deepFreeze([{ sku: "a", priceCents: 999, qty: 1, name: "Tee" }, { sku: "b", priceCents: 333, qty: 2 }]);
  const discounted = api.applyLineDiscount(items, 15);
  assert.equal(discounted[0].priceCents, 849);
  assert.equal(discounted[0].name, "Tee");
  assert.equal(discounted[1].qty, 2);
  assert.equal(api.applyLineDiscount([{ sku: "c", priceCents: 333, qty: 1 }], 50)[0].priceCents, 167);
  for (const i of api.applyLineDiscount([{ sku: "d", priceCents: 1001, qty: 1 }], 33)) assert.ok(Number.isInteger(i.priceCents));
});
test("never changes the items it is given", () => {
  const items = [{ sku: "a", priceCents: 1000, qty: 1 }];
  api.applyLineDiscount(items, 10);
  assert.equal(items[0].priceCents, 1000);
});
