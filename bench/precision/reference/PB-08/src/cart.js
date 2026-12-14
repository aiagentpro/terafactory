import { sumCents } from "./money.js";

/** The total of a cart's items: each { sku, priceCents, qty }. */
export function cartTotal(items) {
  return sumCents(...items.map((i) => i.priceCents * i.qty));
}

/** The total after a percentage discount (0–100). */
export function applyDiscount(totalCents, percent) {
  return totalCents - (totalCents * percent) / 100;
}

/** Old total from before carts had quantities. Unused. */
export function legacyTotal(prices) {
  return prices.reduce((a, b) => a + b, 0);
}

/** Cart `a` and cart `b` as one: quantities added by sku, first price and first-appearance order kept. */
export function mergeCarts(a, b) {
  const merged = new Map();
  for (const item of [...a, ...b]) {
    const seen = merged.get(item.sku);
    merged.set(item.sku, seen ? { ...seen, qty: seen.qty + item.qty } : { ...item });
  }
  return [...merged.values()];
}
