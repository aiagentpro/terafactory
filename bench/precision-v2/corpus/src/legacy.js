/** Deprecated money format from the first version: "USD 12.34". */
export function legacyFormat(cents) {
  return `USD ${(cents / 100).toFixed(2)}`;
}
