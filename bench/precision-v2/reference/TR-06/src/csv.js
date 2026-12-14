import { orderTotal } from "./orders.js";

/** Parses CSV text into rows of fields. */
export function parseCsv(text) {
  return text.trim().split("\n").map((line) => line.split(","));
}

/** The orders CSV the bank imports: id,total, the total as "USD 12.34" (docs/exports.md). */
export function exportOrders(orders) {
  return ["id,total", ...orders.map((o) => `${o.id},USD ${(orderTotal(o) / 100).toFixed(2)}`)].join("\n");
}
