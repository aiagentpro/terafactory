// kanban.md — the account-free tracker (W3-CORE-004, FR-LOOP-04).
// Implementation-defined (docs/symphony-conformance.md): the Symphony
// spec's provider-adapter model assumes a networked tracker; kanban-md is
// a terafactory extension reading a plain Markdown file instead, so the
// loop runs end to end with zero external accounts (NFR-INSTALL-01).
//
// File format (terafactory-defined, no upstream spec to match):
//
//   ## <State Name>
//   - [<identifier>] <title> #label-one #label-two (p1)
//
// A `##` heading names a state (compared case-insensitively per SPEC.md
// §11.3); every `- [...]` line under it is one issue in that state.
// `#label` tokens become lowercase labels; `(pN)` sets priority to the
// integer N. Everything else in the line is the title. Lines indented by
// at least two spaces directly under an item are its description,
// so a ticket can say what done looks like; a description line
// `Blocked by: KEY-1, KEY-2` names the tickets it waits on. No timestamps, assignees,
// blockers, or branch metadata — kanban.md is deliberately the minimal
// tracker, not a rich one.

import { readFileSync, existsSync } from "node:fs";
import type { Issue } from "./workflow.ts";
import type { TrackerAdapter } from "./tracker.ts";
import { MalformedTrackerRecordError } from "./tracker.ts";

const HEADING_PATTERN = /^##\s+(.+?)\s*$/;
const ITEM_PATTERN = /^-\s+\[([^\]]*)\]\s*(.*)$/;
// A label is a whole word that starts with #; `String#visible_length` and `#a_b` in a title are text, not labels.
const LABEL_PATTERN = /(?<![^\s])#([a-zA-Z0-9][a-zA-Z0-9-]*)(?![^\s])/g;
const PRIORITY_PATTERN = /\(p(\d+)\)/i;
const DESCRIPTION_PATTERN = /^ {2,}(\S.*)$/;
const BLOCKED_BY_PATTERN = /^Blocked by:\s*(.+)$/i;

interface ParsedLine {
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly labels: readonly string[];
  readonly priority: number | null;
  readonly description: string | null;
}

interface MalformedLine {
  readonly identifier: string | null;
  readonly detail: string;
}

interface ParseResult {
  readonly good: ParsedLine[];
  readonly malformed: MalformedLine[];
}

// SPEC.md §11.1/§11.3: a state-list call MAY omit an individually
// malformed record (logged); only an id-refresh call for that specific
// record MUST fail. So parsing itself never throws — it collects
// failures per-line and lets each fetch method decide how to react.
export function parseKanbanMd(raw: string): ParseResult {
  const good: ParsedLine[] = [];
  const malformed: MalformedLine[] = [];
  const seenIdentifiers = new Set<string>();
  let currentState: string | null = null;
  // The item the following indented lines describe; any other line ends it.
  let describing: { line: ParsedLine; text: string[] } | null = null;
  const closeDescription = () => {
    if (describing && describing.text.length > 0) good[good.indexOf(describing.line)] = { ...describing.line, description: describing.text.join("\n") };
    describing = null;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const described = describing ? rawLine.match(DESCRIPTION_PATTERN) : null;
    if (describing && described) {
      describing.text.push(described[1]!.trimEnd());
      continue;
    }
    closeDescription();
    const heading = rawLine.match(HEADING_PATTERN);
    if (heading) {
      currentState = heading[1]!;
      continue;
    }
    const item = rawLine.match(ITEM_PATTERN);
    if (!item) continue;

    const identifier = item[1]!.trim();
    if (currentState === null) {
      malformed.push({ identifier: identifier || null, detail: `item "${rawLine.trim()}" appears before any "## State" heading` });
      continue;
    }
    if (identifier === "") {
      malformed.push({ identifier: null, detail: `item "${rawLine.trim()}" has an empty identifier` });
      continue;
    }
    if (seenIdentifiers.has(identifier)) {
      malformed.push({ identifier, detail: `duplicate identifier "${identifier}"` });
      continue;
    }

    let rest = item[2]!;
    const priorityMatch = rest.match(PRIORITY_PATTERN);
    const priority = priorityMatch ? Number(priorityMatch[1]) : null;
    if (priorityMatch) rest = rest.replace(PRIORITY_PATTERN, "");

    const labels = [...rest.matchAll(LABEL_PATTERN)].map((m) => m[1]!.toLowerCase());
    const title = rest.replace(LABEL_PATTERN, "").trim();
    if (title === "") {
      malformed.push({ identifier, detail: `item "${identifier}" has an empty title` });
      continue;
    }

    seenIdentifiers.add(identifier);
    const parsed: ParsedLine = { identifier, title, state: currentState, labels, priority, description: null };
    good.push(parsed);
    describing = { line: parsed, text: [] };
  }
  closeDescription();
  return { good, malformed };
}

function blockersOf(line: ParsedLine, states: ReadonlyMap<string, string>): Issue["blocked_by"] {
  const keys = (line.description ?? "").split("\n").flatMap((l) => BLOCKED_BY_PATTERN.exec(l.trim())?.[1]?.split(",") ?? []).map((k) => k.trim()).filter((k) => k !== "");
  return keys.map((k) => ({ id: k, identifier: k, state: states.get(k) ?? null }));
}

function toIssue(line: ParsedLine, states: ReadonlyMap<string, string> = new Map()): Issue {
  return {
    id: line.identifier,
    native_ref: null,
    identifier: line.identifier,
    title: line.title,
    description: line.description,
    priority: line.priority,
    state: line.state,
    branch_name: null,
    url: null,
    assignee_id: null,
    labels: line.labels,
    blocked_by: blockersOf(line, states),
    dispatchable: true,
    created_at: null,
    updated_at: null,
  };
}

export class KanbanMdTracker implements TrackerAdapter {
  constructor(private readonly path: string) {}

  private parse(): ParseResult {
    if (!existsSync(this.path)) return { good: [], malformed: [] };
    return parseKanbanMd(readFileSync(this.path, "utf8"));
  }

  async fetchIssuesByStates(states: readonly string[]): Promise<Issue[]> {
    if (states.length === 0) return [];
    const wanted = new Set(states.map((s) => s.toLowerCase()));
    const { good, malformed } = this.parse();
    for (const m of malformed) {
      process.stderr.write(`kanban.md: skipping malformed record — ${m.detail}\n`);
    }
    const stateOf = new Map(good.map((l) => [l.identifier, l.state]));
    return good.filter((line) => wanted.has(line.state.toLowerCase())).map((l) => toIssue(l, stateOf));
  }

  async fetchIssuesByIds(ids: readonly string[]): Promise<Issue[]> {
    if (ids.length === 0) return [];
    const { good, malformed } = this.parse();
    const requestedSet = new Set(ids);
    const badMatch = malformed.find((m) => m.identifier !== null && requestedSet.has(m.identifier));
    if (badMatch) {
      throw new MalformedTrackerRecordError(this.path, badMatch.detail);
    }
    const byId = new Map(good.map((line) => [line.identifier, line]));
    const states = new Map(good.map((l) => [l.identifier, l.state]));
    const results: Issue[] = [];
    for (const id of ids) {
      const line = byId.get(id);
      if (line) results.push(toIssue(line, states)); // absent = "no longer visible", omitted per §11.1
    }
    return results;
  }
}
