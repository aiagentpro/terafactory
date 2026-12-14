const SYMBOLS = { USD: "$", GBP: "£" };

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

/** A typed dollar amount ("$1,234.50", "-$3.10", "12") as integer cents. */
export function parseMoney(text) {
  const m = /^(-)?\$?(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!m) throw new TypeError(`not an amount: ${text}`);
  const cents = Number(m[2].replaceAll(",", "")) * 100 + Number((m[3] ?? "0").padEnd(2, "0"));
  return m[1] ? -cents : cents;
}
