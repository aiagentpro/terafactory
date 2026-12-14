# Promotions

- A promotion is `{ code, percent, start, end }`; dates are calendar dates
  as `YYYY-MM-DD` strings, with no time of day and no time zone.
- A promotion applies from its start date to its end date, both days
  included.
- A coupon applies to a cart at most once: applying the same code again
  changes nothing.
