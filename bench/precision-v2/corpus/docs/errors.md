# Errors

- A currency the shop does not support is refused with a `RangeError`
  whose message is exactly `Unknown currency: <code>`, e.g.
  `Unknown currency: JPY`.
- An unknown coupon code is refused with a `RangeError` whose message is
  exactly `Unknown coupon: <code>`.
