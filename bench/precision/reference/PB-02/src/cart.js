import { sumCents } from "./money.js";

/** The total of a cart's items: each { sku, priceCents, qty }. */
export function cartTotal(items) {
  return sumCents(...items.map((i) => i.priceCents * i.qty));
}

/** The tax on a cart's total at `rate`, in cents rounded half up. */
export function cartTax(items, rate) {
  if (rate < 0) throw new RangeError("rate must not be negative");
  const exact = cartTotal(items) * rate;
  return Math.sign(exact) * Math.round(Math.abs(exact) + Number.EPSILON);
}

/** The total after a percentage discount (0–100). */
export function applyDiscount(totalCents, percent) {
  return totalCents - (totalCents * percent) / 100;
}

/** Old total from before carts had quantities. Unused. */
export function legacyTotal(prices) {
  return prices.reduce((a, b) => a + b, 0);
}
