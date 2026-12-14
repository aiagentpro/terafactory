# Inventory

- Stock is a plain object, SKU to count.
- A reservation takes several lines at once and is all or nothing: if any
  line asks for more than is in stock, nothing is reserved and the stock is
  unchanged.
- A reservation that cannot be met is refused with a `RangeError`, so the
  caller knows; a SKU the stock does not hold has none in stock.
