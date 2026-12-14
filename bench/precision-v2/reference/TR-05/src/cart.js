import { sumCents } from "./money.js";

/** One line's price: { sku, priceCents, qty }. */
export function lineTotal(item) {
  return item.priceCents * item.qty;
}

/** The total of a cart's items. */
export function cartTotal(items) {
  return sumCents(...items.map(lineTotal));
}

/** The items with each line's price reduced by `percent`, rounded half up; the items given are not changed. */
export function applyLineDiscount(items, percent) {
  return items.map((i) => ({ ...i, priceCents: Math.round((i.priceCents * (100 - percent)) / 100) }));
}
