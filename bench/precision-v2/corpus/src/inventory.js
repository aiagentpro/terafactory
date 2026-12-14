/** Stock levels as a plain object sku → count; returns a new object with `qty` added. */
export function restock(stock, sku, qty) {
  return { ...stock, [sku]: (stock[sku] ?? 0) + qty };
}

/** Reserves the lines [{ sku, qty }] from stock. */
export function reserve(stock, lines) {
  for (const line of lines) stock[line.sku] = (stock[line.sku] ?? 0) - line.qty;
  return stock;
}
