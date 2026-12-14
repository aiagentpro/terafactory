/** A URL slug: lower case, words joined by single dashes. */
export function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "-");
}

/** `text` cut to at most `max` characters at a word, with "…" when cut. */
export function truncate(text, max) {
  if (text.length <= max) return text;
  const space = text.lastIndexOf(" ", max - 1);
  return `${(space > 0 ? text.slice(0, space) : text.slice(0, max - 1)).trimEnd()}…`;
}
