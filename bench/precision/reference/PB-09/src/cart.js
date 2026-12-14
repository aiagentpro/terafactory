import { sumCents } from "./money.js";

/** The total of a cart's items: each { sku, priceCents, qty }. */
export function cartTotal(items) {
  return sumCents(...items.map((i) => i.priceCents * i.qty));
}

/** The total after a percentage discount, in whole cents rounded half up, never below 0. */
export function applyDiscount(totalCents, percent) {
  if (percent < 0) throw new RangeError("percent must not be negative");
  return Math.max(0, Math.round(totalCents - (totalCents * percent) / 100));
}

/** Old total from before carts had quantities. Unused. */
export function legacyTotal(prices) {
  return prices.reduce((a, b) => a + b, 0);
}
