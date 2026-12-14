import { findPromo } from "./promotions.js";
import { sumCents } from "./money.js";

/** One line's price: { sku, priceCents, qty }. */
export function lineTotal(item) {
  return item.priceCents * item.qty;
}

/** The total of a cart's items. */
export function cartTotal(items) {
  return sumCents(...items.map(lineTotal));
}

/** The cart { items, coupons } with the promotion's code applied once; an unknown code is refused. */
export function applyCoupon(cart, code) {
  if (!findPromo(code)) throw new RangeError(`Unknown coupon: ${code}`);
  return cart.coupons.includes(code) ? cart : { ...cart, coupons: [...cart.coupons, code] };
}
