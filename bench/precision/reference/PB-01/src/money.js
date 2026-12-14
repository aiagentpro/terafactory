const SYMBOLS = { USD: "$", GBP: "£" };

/** Formats integer cents as a currency string, e.g. 1234 → "$12.34", or "12,34 €" for EUR. */
export function formatMoney(cents, currency = "USD") {
  if (currency === "EUR") return `${(cents / 100).toFixed(2).replace(".", ",")} €`;
  const symbol = SYMBOLS[currency];
  if (symbol === undefined) throw new Error(`unknown currency ${currency}`);
  return `${symbol}${(cents / 100).toFixed(2)}`;
}

/** Adds amounts in cents. */
export function sumCents(...amounts) {
  return amounts.reduce((total, a) => total + a, 0);
}
