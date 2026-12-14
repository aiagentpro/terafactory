import { sumCents } from "./money.js";

/** One line's price: { sku, priceCents, qty }. */
export function lineTotal(item) {
  return item.priceCents * item.qty;
}

/** The total of a cart's items. */
export function cartTotal(items) {
  return sumCents(...items.map(lineTotal));
}
