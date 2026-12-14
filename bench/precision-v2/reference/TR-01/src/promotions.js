/** The shop's promotions. */
export const PROMOTIONS = [
  { code: "SPRING10", percent: 10, start: "2026-03-01", end: "2026-03-31" },
  { code: "SAVE20", percent: 20, start: "2026-01-01", end: "2026-12-31" },
];

/** The promotion with this code, or undefined. */
export function findPromo(code) {
  return PROMOTIONS.find((p) => p.code === code);
}

/** Whether the promotion applies on the calendar date ("YYYY-MM-DD"): its start and end days included. */
export function isPromoValid(promo, date) {
  return promo.start <= date && date <= promo.end;
}
