const SYMBOLS = { USD: "$", GBP: "£", EUR: "€" };
// Conversion rates per 1000 units: 1000 USD cents buy 900 EUR cents.
export const RATES = { USD: { EUR: 900, GBP: 780, USD: 1000 }, EUR: { USD: 1110, GBP: 870, EUR: 1000 }, GBP: { USD: 1280, EUR: 1150, GBP: 1000 } };

/** Formats integer cents as a currency string, e.g. 1234 → "$12.34". */
export function formatMoney(cents, currency = "USD") {
  const symbol = SYMBOLS[currency];
  if (symbol === undefined) throw new Error(`unknown currency ${currency}`);
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

/** Adds amounts in cents. */
export function sumCents(...amounts) {
  return amounts.reduce((total, a) => total + a, 0);
}

/** An amount in `from` cents converted to `to` cents, rounded half to even (docs/pricing.md). */
export function convert(cents, from, to) {
  const scaled = cents * RATES[from][to];
  const whole = Math.floor(scaled / 1000);
  const rest = scaled - whole * 1000;
  if (rest > 500) return whole + 1;
  if (rest < 500) return whole;
  return whole % 2 === 0 ? whole : whole + 1;
}
