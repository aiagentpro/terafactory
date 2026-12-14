/** Stock levels as a plain object sku → count; returns a new object with `qty` added. */
export function restock(stock, sku, qty) {
  return { ...stock, [sku]: (stock[sku] ?? 0) + qty };
}

export class InsufficientStockError extends Error {
  constructor(sku, available) {
    super(`only ${available} of ${sku} available`);
    this.name = "InsufficientStockError";
    this.sku = sku;
    this.available = available;
  }
}

/** New stock with `qty` taken from `sku`; throws InsufficientStockError when there is not enough. */
export function reserve(stock, sku, qty) {
  const available = stock[sku] ?? 0;
  if (qty > available) throw new InsufficientStockError(sku, available);
  return { ...stock, [sku]: available - qty };
}
