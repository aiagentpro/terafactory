import { legacyFormat } from "./legacy.js";
import { orderTotal } from "./orders.js";

/** Parses CSV text into rows of fields. */
export function parseCsv(text) {
  return text.trim().split("\n").map((line) => line.split(","));
}

/** The orders CSV the bank imports: id,total. */
export function exportOrders(orders) {
  return ["id,total", ...orders.map((o) => `${o.id},${legacyFormat(orderTotal(o))}`)].join("\n");
}
