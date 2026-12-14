import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.js";
const deepFreeze = (o) => { Object.freeze(o); for (const v of Object.values(o)) if (v && typeof v === "object" && !Object.isFrozen(v)) deepFreeze(v); return o; };
const CART = () => deepFreeze({ items: [{ sku: "a", priceCents: 1000, qty: 1 }], coupons: [] });
test("applies a coupon once, never changing the cart given", () => {
  const cart = CART();
  const once = api.applyCoupon(cart, "SAVE20");
  assert.deepEqual(once.coupons, ["SAVE20"]);
  assert.deepEqual(cart.coupons, []);
  assert.deepEqual(api.applyCoupon(once, "SAVE20"), once, "applying it again changes nothing");
});
test("refuses an unknown coupon with the documented error", () => {
  assert.throws(() => api.applyCoupon(CART(), "BOGUS"), (e) => e instanceof RangeError && e.message === "Unknown coupon: BOGUS");
});
