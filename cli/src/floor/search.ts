// Search across the floor for one viewer (W6-FLOOR-014, design.md §13.7
// Controls and Keyboard, FR-FLOOR-03, FR-PERSONA-01). It runs over what the
// viewer is already authorized to read (their floor view, Git view, agents
// and signed history), so no result, count or snippet can reveal a unit or
// field their roles cannot read. It only finds and opens; it never acts.

import type { FactoryState } from "../types/generated/factory-state.ts";
import type { GitView } from "./git-view.ts";
import type { HistoryView } from "./history.ts";

/** Results per kind: enough to find a thing by a fragment of its key, few enough to scan. */
export const SEARCH_LIMIT_PER_KIND = 8;
/** A query longer than this is not a key or a title fragment. */
export const SEARCH_MAX_QUERY = 200;

export interface SearchHit {
  readonly kind: "unit" | "commit" | "agent" | "record";
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly href: string;
}

export interface SearchResult {
  readonly query: string;
  readonly groups: readonly { readonly kind: SearchHit["kind"]; readonly hits: readonly SearchHit[]; readonly more: boolean }[];
  /** The read model the results come from, so the page can say how current they are. */
  readonly projection: FactoryState["projection"];
}

export interface SearchSources {
  /** The viewer's floor view (floorViewFor), or null when they see no floor. */
  readonly floor: FactoryState | null;
  /** The viewer's Git view, or null when it cannot be read or they may not see it. */
  readonly git: GitView | null;
  readonly history: HistoryView;
}

const STATE_WORD: Readonly<Record<string, string>> = {
  queued: "In backlog", planned: "Planned", building: "Building", verifying: "Testing", certified: "Certified",
  releasing: "Releasing", released: "Released", halted: "Stopped", superseded: "Superseded",
};

/** Whether every word of the query appears in one of the fields, ignoring case. */
function matches(query: string, ...fields: readonly (string | null | undefined)[]): boolean {
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

export function search(rawQuery: string, sources: SearchSources): SearchResult {
  const query = rawQuery.trim().slice(0, SEARCH_MAX_QUERY);
  const projection = sources.floor?.projection ?? { last_event_id: null, age_ms: 0 };
  if (query === "") return { query, groups: [], projection };
  const all: SearchHit[] = [];
  const floor = sources.floor;
  if (floor) {
    for (const [id, u] of Object.entries(floor.units).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const run = floor.runs[u.run_id];
      if (matches(query, id, run?.title, run?.source)) {
        all.push({ kind: "unit", id, label: run?.title ? `${id} ${run.title}` : id, detail: u.state === "halted" ? `Stopped in ${u.station}` : STATE_WORD[u.state] ?? u.state, href: `/units/${encodeURIComponent(id)}` });
      }
    }
    for (const [agent, a] of Object.entries(floor.agents ?? {})) {
      if (matches(query, agent)) all.push({ kind: "agent", id: agent, label: agent, detail: `${a.units_working} working, ${a.certified} certified, ${a.inspected} inspected`, href: "/agents" });
    }
  }
  for (const c of sources.git?.commits ?? []) {
    if (matches(query, c.sha, c.subject, c.unit_id)) all.push({ kind: "commit", id: c.sha, label: c.subject, detail: `${c.sha.slice(0, 7)} on ${c.ref}`, href: `/git?commit=${c.sha}` });
  }
  for (const r of sources.history.records) {
    if (matches(query, r.record_id, r.unit_id, r.agent)) {
      all.push({ kind: "record", id: r.record_id, label: r.record_id, detail: `${r.state === "certified" ? "Certified" : r.state === "held" ? "Held" : r.state === "first_change" ? "First change" : "Sealing"}, ${r.unit_id}`, href: `/records/${encodeURIComponent(r.record_id)}` });
    }
  }
  const kinds: SearchHit["kind"][] = ["unit", "commit", "agent", "record"];
  return {
    query,
    projection,
    groups: kinds.flatMap((kind) => {
      const hits = all.filter((h) => h.kind === kind);
      return hits.length === 0 ? [] : [{ kind, hits: hits.slice(0, SEARCH_LIMIT_PER_KIND), more: hits.length > SEARCH_LIMIT_PER_KIND }];
    }),
  };
}
