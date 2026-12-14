/** An order placed from a cart's items on a date: { items, date }. */
export function placeOrder(items, date) {
  return { items: items.map((i) => ({ ...i })), date };
}

/** What an order costs. */
export function orderTotal(order) {
  let total = 0;
  for (const i of order.items) total += i.priceCents * i.qty;
  return total;
}
