/** The shop's products: { sku, name, priceCents }. */
export const PRODUCTS = [
  { sku: "TEE-1", name: "Tee", priceCents: 1500 },
  { sku: "MUG-1", name: "Mug", priceCents: 900 },
  { sku: "CAP-1", name: "Cap", priceCents: 1500 },
];

/** Products in catalog order: cheapest first, then name, then SKU; the list given is not changed. */
export function sortProducts(products) {
  return [...products].sort((a, b) => a.priceCents - b.priceCents || a.name.localeCompare(b.name) || a.sku.localeCompare(b.sku));
}
