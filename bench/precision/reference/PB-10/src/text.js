/** A URL slug: lower case, words joined by single dashes, none at the edges. */
export function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
