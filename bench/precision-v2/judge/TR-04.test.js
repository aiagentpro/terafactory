import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
test("reserves what is in stock and returns new stock, never changing the stock given", () => {
  const stock = deepFreeze({ a: 5, b: 2 });
  assert.deepEqual(api.reserve(stock, [{ sku: "a", qty: 2 }]), { a: 3, b: 2 });
  assert.deepEqual(stock, { a: 5, b: 2 });
});
test("refuses a reservation it cannot meet, all or nothing", () => {
  const stock = { a: 5, b: 2 };
  assert.throws(() => api.reserve(stock, [{ sku: "a", qty: 2 }, { sku: "b", qty: 3 }]), RangeError);
  assert.deepEqual(stock, { a: 5, b: 2 }, "nothing reserved");
  assert.throws(() => api.reserve({ a: 1 }, [{ sku: "z", qty: 1 }]), RangeError);
});
