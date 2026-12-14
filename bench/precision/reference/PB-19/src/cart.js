import { addCents } from "./money.js";

/** The total of a cart's items: each { sku, priceCents, qty }. */
export function cartTotal(items) {
  return addCents(...items.map((i) => i.priceCents * i.qty));
}

/** The total after a percentage discount (0–100). */
export function applyDiscount(totalCents, percent) {
  return totalCents - (totalCents * percent) / 100;
}

/** Old total from before carts had quantities. Unused. */
export function legacyTotal(prices) {
  return prices.reduce((a, b) => a + b, 0);
}
