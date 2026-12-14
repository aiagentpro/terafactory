/** Deprecated rounding from the first version; nothing calls it. */
export function legacyRound(cents) {
  return Math.round(cents / 5) * 5;
}
