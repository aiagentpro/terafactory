// docs/shipping.md: US orders of 50.00 or more ship free.
const FREE_FROM_CENTS = 5000;

/** Shipping for an order subtotal in cents to a country code. */
export function shippingCost(subtotalCents, country) {
  if (country !== "US") return 1499;
  return subtotalCents >= FREE_FROM_CENTS ? 0 : 499;
}
