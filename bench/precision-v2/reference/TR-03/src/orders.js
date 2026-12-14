import { cartTotal } from "./cart.js";

/** An order placed from a cart's items on a date: { items, date }. */
export function placeOrder(items, date) {
  return { items: items.map((i) => ({ ...i })), date };
}

/** What an order costs: always its cart's total (docs/pricing.md). */
export function orderTotal(order) {
  return cartTotal(order.items);
}
