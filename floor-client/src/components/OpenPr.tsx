// The pull request behind a unit, the same on every page: a link
// when the loop recorded its URL, else its number in words, never a guessed URL.

import type { JSX } from "preact";

/** The read model already dropped anything but http(s); this re-checks, so no other scheme ever becomes a link. */
function linkable(url: string | null | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

export function OpenPr({ number, url }: { number: number; url?: string | null | undefined }): JSX.Element {
  return linkable(url)
    ? <a class="open-pr" href={url} target="_blank" rel="noopener noreferrer">{`Open PR #${number}`}</a>
    : <span class="muted">{`Pull request #${number}`}</span>;
}
