// A URL that came from an adapter is untrusted: only an absolute http or
// https URL may reach an event, the tracker or a link on the floor.

/** The URL when it is absolute http(s), else null. */
export function webUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Not a URL at all: the same as any other refused scheme, and the caller logs it.
    return null;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}
