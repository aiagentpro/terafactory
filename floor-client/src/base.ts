// Where this floor is mounted (ADR-080 D6): at the root of a Team
// Server, or under /o/<org>/p/<project> on the hosted platform, so two tabs
// on two organizations work side by side. Every API call, link and
// navigation goes through `at`; sign-in and assets stay at the root.

const MOUNT = /^\/o\/[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,39}(?:\/p\/[a-z0-9][a-z0-9._-]{0,99})?(?=\/|$)/;

/** The mount a page path is under, or "" at the root. */
export function mountOf(pathname: string): string {
  return MOUNT.exec(pathname)?.[0] ?? "";
}

export const BASE = typeof window === "undefined" ? "" : mountOf(window.location.pathname);

/** The organization a mount is under, as `/o/<org>`, or "" for a Team Server's root. */
export function orgOf(mount: string): string {
  return /^\/o\/[^/]+/.exec(mount)?.[0] ?? "";
}

/** The organization this hosted platform page is under, or "" on a Team Server: its projects, people and history are the organization's. */
export const ORG_BASE = orgOf(BASE);

/** A path of this floor as the browser must ask for it. */
export function at(path: string): string {
  if (!path.startsWith("/") || path.startsWith("/auth/") || path.startsWith("/assets/") || (BASE !== "" && path.startsWith(`${BASE}/`))) return path;
  return `${BASE}${path}`;
}

/** A page path as the floor's router knows it, without the mount. */
export function withinMount(pathname: string): string {
  return BASE !== "" && pathname.startsWith(BASE) ? pathname.slice(BASE.length) || "/" : pathname;
}
