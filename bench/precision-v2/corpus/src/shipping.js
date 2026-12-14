/** Shipping for an order subtotal in cents to a country code. */
export function shippingCost(subtotalCents, country) {
  return country === "US" ? 499 : 1499;
}
