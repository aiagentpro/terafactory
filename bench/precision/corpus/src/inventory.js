/** Stock levels as a plain object sku → count; returns a new object with `qty` added. */
export function restock(stock, sku, qty) {
  return { ...stock, [sku]: (stock[sku] ?? 0) + qty };
}
