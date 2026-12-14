const SYMBOLS = { USD: "$", GBP: "£" };

/** Formats integer cents as a currency string, e.g. 1234 → "$12.34", -500 → "-$5.00". */
export function formatMoney(cents, currency = "USD") {
  const symbol = SYMBOLS[currency];
  if (symbol === undefined) throw new Error(`unknown currency ${currency}`);
  return `${cents < 0 ? "-" : ""}${symbol}${(Math.abs(cents) / 100).toFixed(2)}`;
}

/** Adds amounts in cents. */
export function sumCents(...amounts) {
  return amounts.reduce((total, a) => total + a, 0);
}
