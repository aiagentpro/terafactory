// A plan's story as the person reviewing it reads it:
// what it does, the criteria that prove it, the assumptions the agent made
// for it, and the stories it waits for, read from the story's own ticket
// text, so a plan raised before these were asked for shows them too.

import { criteriaFromDescription } from "../loop/traceability.ts";

export interface StoryCriterion {
  readonly ac_id: string;
  readonly given: string;
  readonly when: string;
  readonly then: string;
  readonly check: string;
}

export interface StoryDetail {
  /** What the story does and why, in the agent's paragraphs, without its assumptions, criteria or bookkeeping lines. */
  readonly about: string;
  readonly criteria: readonly StoryCriterion[];
  /** Each decision the agent made where the description said nothing, as it wrote it. */
  readonly assumptions: readonly string[];
  /** The stories it waits for, by key. */
  readonly after: readonly string[];
}

// A card's bookkeeping, written by the plan's sink, which the person does not need to read again.
const META = /^(Parent|Epic|Files|Domain):/;
const BLOCKED = /^Blocked by:\s*(.+)$/;
// Where a paragraph of a story's description begins, its lines wrapped as the agent wrote them.
const OPENER = /^(Assumed\b|Not in this plan\b|Why it matters\b|Privacy\b|This story\b|The next story\b)/;
const ASSUMED = /^Assumed\b\s*:?\s*/;

/** The story's detail from its ticket description; empty parts when there is none. */
export function storyDetail(description: string | null): StoryDetail {
  const paragraphs: string[][] = [];
  const after: string[] = [];
  let fenced = false;
  for (const raw of (description ?? "").split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) { fenced = !fenced; continue; }
    if (fenced || META.test(line) || line === "Acceptance criteria:" || criteriaFromDescription(line)) continue;
    const blocked = BLOCKED.exec(line);
    if (blocked) { after.push(...blocked[1]!.split(",").map((k) => k.trim()).filter(Boolean)); continue; }
    if (line === "") { if (paragraphs.at(-1)?.length) paragraphs.push([]); continue; }
    if (OPENER.test(line) || paragraphs.length === 0) paragraphs.push([line]);
    else paragraphs.at(-1)!.push(line);
  }
  const texts = paragraphs.map((p) => p.join(" ")).filter(Boolean);
  const criteria = (criteriaFromDescription(description) ?? []).map((c) => ({ ac_id: c.ac_id, given: c.given, when: c.when, then: c.then, check: c.check }));
  return {
    about: texts.filter((t) => !ASSUMED.test(t)).join("\n\n"),
    criteria,
    assumptions: texts.filter((t) => ASSUMED.test(t)).map((t) => (/^Assumed\s*:/.test(t) ? t.replace(ASSUMED, "") : t)),
    after: [...new Set(after)],
  };
}
