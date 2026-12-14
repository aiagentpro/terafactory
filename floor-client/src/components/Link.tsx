// An in-app link: a real anchor (open in a new tab works, deep links are
// stable) that moves without a page load, so the live feed stays open.

import type { ComponentChildren, JSX } from "preact";
import { navigate } from "../router.ts";
import { at } from "../base.ts";

export function Link({ href, children, ...rest }: { href: string; children: ComponentChildren } & Omit<JSX.HTMLAttributes<HTMLAnchorElement>, "href" | "onClick">): JSX.Element {
  return <a href={at(href)} onClick={(e) => navigate(e as unknown as MouseEvent, href)} {...rest}>{children}</a>;
}
