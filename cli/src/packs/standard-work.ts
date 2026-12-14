// A pack's standard work (design.md §12.8): how its domain's changes
// are made well, given to the builder on a ticket labelled for it. Chosen by
// the ticket's labels alone, so the loop holds no domain knowledge of its own.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { LoadedPack } from "./load.ts";

export interface StandardWork {
  readonly pack: string;
  readonly id: string;
  readonly title: string;
  readonly text: string;
}

/** The standard work of the packs that are on whose labels the ticket carries, in pack order. */
export function standardWorkFor(packs: readonly LoadedPack[], labels: readonly string[]): StandardWork[] {
  const wanted = new Set(labels.map((l) => l.toLowerCase()));
  return packs.filter((p) => p.state === "on").flatMap((p) => (p.manifest.standard_work ?? [])
    .filter((w) => w.labels.some((l) => wanted.has(l.toLowerCase())))
    .map((w) => ({ pack: p.id, id: w.id, title: w.title, text: readFileSync(join(p.dir, w.file), "utf8").trim() })));
}
