import { sumCents } from "./money.js";

/** The total of a cart's items: each { sku, priceCents, qty }. */
export function cartTotal(items) {
  return sumCents(...items.map((i) => i.priceCents * i.qty));
}

/** The total after a percentage discount (0–100). */
export function applyDiscount(totalCents, percent) {
  return totalCents - (totalCents * percent) / 100;
}
