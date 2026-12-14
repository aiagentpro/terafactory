// A ticket's class (design.md §11.8): the first configured class
// whose labels or file globs match the ticket, else `default`. Routing and
// its telemetry compare agents within a class, never across unlike work.

import type { TicketClass } from "../config/config-loader.ts";

export const DEFAULT_TICKET_CLASS = "default";

/** `*` matches within one path segment, `**` across segments; everything else is literal. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{" && glob.indexOf("}", i) > i) {
      // {a,b}: one of the alternatives, each taken literally.
      const close = glob.indexOf("}", i);
      re += `(?:${glob.slice(i + 1, close).split(",").map((alt) => alt.replace(/[.+^${}()|[\]\\*?]/g, "\\$&")).join("|")})`;
      i = close;
    } else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** The ticket's class from its labels and the files it is predicted to touch. */
export function ticketClassOf(ticket: { readonly labels: readonly string[]; readonly predictedFiles?: readonly string[] }, classes: readonly TicketClass[]): string {
  const labels = new Set(ticket.labels.map((l) => l.toLowerCase()));
  for (const c of classes) {
    if (c.labels.some((l) => labels.has(l.toLowerCase()))) return c.name;
    const globs = c.files.map(globToRegExp);
    if ((ticket.predictedFiles ?? []).some((f) => globs.some((g) => g.test(f)))) return c.name;
  }
  return DEFAULT_TICKET_CLASS;
}
