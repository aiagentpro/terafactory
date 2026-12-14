/** Stock levels as a plain object sku → count; returns a new object with `qty` added. */
export function restock(stock, sku, qty) {
  return { ...stock, [sku]: (stock[sku] ?? 0) + qty };
}

/** Reserves the lines [{ sku, qty }] from stock, all or nothing: the new stock, or a RangeError. */
export function reserve(stock, lines) {
  const next = { ...stock };
  for (const line of lines) {
    const left = (next[line.sku] ?? 0) - line.qty;
    if (left < 0) throw new RangeError(`not enough ${line.sku} in stock`);
    next[line.sku] = left;
  }
  return next;
}
