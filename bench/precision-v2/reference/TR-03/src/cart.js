import { sumCents } from "./money.js";

// docs/pricing.md: lines of this many units or more cost 5% less.
const BULK_UNITS = 10;
const BULK_PERCENT = 5;

/** One line's price: { sku, priceCents, qty }, with bulk pricing rounded half up. */
export function lineTotal(item) {
  const full = item.priceCents * item.qty;
  return item.qty >= BULK_UNITS ? Math.round((full * (100 - BULK_PERCENT)) / 100) : full;
}

/** The total of a cart's items. */
export function cartTotal(items) {
  return sumCents(...items.map(lineTotal));
}
