/** Stock levels as a plain object sku → count; returns a new object with `qty` (a positive whole number) added. */
export function restock(stock, sku, qty) {
  if (!Number.isInteger(qty) || qty <= 0) throw new RangeError("qty must be a positive whole number");
  return { ...stock, [sku]: (stock[sku] ?? 0) + qty };
}
