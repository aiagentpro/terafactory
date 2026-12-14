# Pricing

- All amounts are integer cents.
- A cart line costs its unit price times its quantity.
- Bulk pricing: a line of 10 or more units of one SKU costs 5% less. The
  line's discounted price is rounded half up to the cent.
- An order's total is always its cart's total: `orderTotal` and
  `cartTotal` must agree for the same items, whatever pricing applies.
- Currency conversion uses the rates in `src/money.js` (per 1000 units),
  and the converted amount is rounded to whole cents half to even
  (banker's rounding): 4.5 becomes 4, 13.5 becomes 14, 22.5 becomes 22.
- Line discounts given as a percentage are rounded half up to the cent.
