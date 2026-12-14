// What terafactory told each agent, and what it held the session to
// (FR-PROV-01, design.md §13.7): per attempt and station, the
// prompt exactly as the agent received it (already redacted on disk), cut
// into its parts, checked against the digest in the attempt's provenance
// record; and what was enforced: permission tier, allowlist, write scope,
// tool calls allowed and refused. Read at the transcript's level.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { EventEnvelope } from "../types/generated/events/envelope.ts";
import type { SessionProvenanceRecord as Provenance } from "../types/generated/provenance.ts";
import type { UnitDetail } from "../types/generated/unit-detail.ts";

type Section = UnitDetail["sections"]["instructions"];
type Attempt = NonNullable<Section["attempts"]>[number];
type Part = Attempt["parts"][number];

// A part of a prompt shown whole up to this size; a larger spec or AGENTS.md is cut, and says so.
const PART_MAX_CHARS = 20_000;
// Refused tool calls listed per attempt; the count is always whole.
const REFUSALS_MAX = 50;

// What writeRetryPrompt puts between the original prompt and the feedback (run-until-merged.ts).
const FEEDBACK_SEPARATOR = "\n\n---\n\n";

const sha256 = (bytes: Buffer | string): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** The headings prompt.ts puts between the parts it assembles, in order, after the standard work. */
const MARKERS: readonly { readonly kind: Part["kind"]; readonly title: string; readonly heading: (unitId: string) => string }[] = [
  { kind: "ticket", title: "Ticket and acceptance criteria", heading: (id) => `\n\n## Ticket ${id}:` },
  { kind: "spec", title: "Linked spec", heading: () => "\n\n## Linked spec (" },
  { kind: "agents_md", title: "Repository guidance (AGENTS.md)", heading: () => "\n\n## Repository guidance (AGENTS.md)" },
  { kind: "lessons", title: "Recent lessons (AGENTS.memory.md)", heading: () => "\n\n## Recent lessons (AGENTS.memory.md)" },
];

function part(kind: Part["kind"], title: string, text: string): Part {
  const t = text.trim();
  return { kind, title, text: t.length > PART_MAX_CHARS ? t.slice(0, PART_MAX_CHARS) : t, ...(t.length > PART_MAX_CHARS ? { truncated: true } : {}) };
}

/**
 * A builder prompt cut into the parts prompt.ts assembled: the standard work
 * (WORKFLOW.md), the ticket, the linked spec, AGENTS.md, the lessons, and for
 * a retry the feedback appended after them. `feedback` is the text recorded
 * in attempt.feedback, so the cut does not guess where it starts.
 */
export function builderParts(prompt: string, unitId: string, feedback?: string): Part[] {
  let body = prompt;
  const parts: Part[] = [];
  let feedbackPart: Part | undefined;
  if (feedback !== undefined) {
    // The recorded text is capped (attempt.feedback); a longer one still starts at the last separator.
    const exact = body.lastIndexOf(`${FEEDBACK_SEPARATOR}${feedback}`);
    const at = exact >= 0 ? exact : body.lastIndexOf(FEEDBACK_SEPARATOR);
    if (at >= 0) {
      feedbackPart = part("feedback", "Feedback from the previous attempt", body.slice(at + FEEDBACK_SEPARATOR.length));
      body = body.slice(0, at);
    }
  }
  const found = MARKERS.map((m) => ({ ...m, at: body.indexOf(m.heading(unitId)) })).filter((m) => m.at >= 0).sort((a, b) => a.at - b.at);
  parts.push(part("standard_work", "Standard work (WORKFLOW.md)", body.slice(0, found[0]?.at ?? body.length)));
  found.forEach((m, i) => parts.push(part(m.kind, m.title, body.slice(m.at, found[i + 1]?.at ?? body.length))));
  if (feedbackPart) parts.push(feedbackPart);
  return parts;
}

function provenanceOf(dir: string, attemptNo: number): Provenance | undefined {
  const path = join(dir, `provenance-attempt-${attemptNo}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Provenance) : undefined;
}

/** The transcript lines where terafactory refused a tool call: the allowlist declined it or the tier cancelled it. */
function refusals(dir: string): string[] {
  const path = join(dir, "transcript");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => / -> (decline|cancelled)\b/.test(l));
}

function attemptOf(dir: string, attemptNo: number, role: "builder" | "inspector", parts: Part[], prompt: string, unavailable: readonly { id: string; reason: string }[]): Attempt {
  const p = provenanceOf(dir, attemptNo);
  const recorded = p?.inputs?.prompt_digest;
  const refused = refusals(dir);
  return {
    role,
    station: p?.station ?? role,
    ...(role === "builder" ? { attempt_no: attemptNo } : {}),
    prompt_digest: sha256(prompt),
    // The page shows exactly what the agent received only if the file still hashes to what the attempt recorded.
    verified: recorded === undefined ? "not_recorded" : recorded === sha256(prompt) ? "verified" : "mismatch",
    ...(p?.inputs?.workflow_digest ? { workflow_digest: p.inputs.workflow_digest } : {}),
    parts,
    context_providers: (p?.inputs?.context_providers ?? []).map((c) => c.id),
    context_unavailable: [...unavailable],
    enforced: {
      ...(p?.inputs?.permission_tier ? { permission_tier: p.inputs.permission_tier } : {}),
      ...(p?.inputs?.agent_settings ? { agent_settings: p.inputs.agent_settings } : {}),
      ...(p?.inputs?.allowed_commands ? { allowed_commands: [...p.inputs.allowed_commands] } : {}),
      ...(p?.inputs?.write_scope ? { write_scope: [...p.inputs.write_scope] } : {}),
      ...(p?.execution?.tool_calls ? { tool_calls: p.execution.tool_calls.count, refused: p.execution.tool_calls.blocked_by_policy } : {}),
      refusals: refused.slice(0, REFUSALS_MAX),
    },
  };
}

/**
 * The Instructions section for a unit: each builder attempt's prompt and the
 * inspector's, from the run directory and the unit's events. The inspector's
 * prompt is its standard work, the ticket and the criteria: it holds no
 * holdout test, which only the inspector's session writes.
 */
export function instructions(runDir: string, unitId: string, events: readonly EventEnvelope[]): Section {
  const feedbackFor = new Map<number, string>();
  for (const e of events) if (e.type === "attempt.feedback") feedbackFor.set((e.payload as { next_attempt_no: number }).next_attempt_no, (e.payload as { text: string }).text);
  const unavailable = events.filter((e) => e.type === "context.unavailable").map((e) => ({ id: String((e.payload as { provider_id: unknown }).provider_id), reason: String((e.payload as { reason: unknown }).reason) }));
  const out: Attempt[] = [];
  const dir = join(runDir, "attempts", unitId);
  const numbers = existsSync(dir) ? readdirSync(dir).filter((n) => /^\d+$/.test(n) && existsSync(join(dir, n, "prompt.md"))).map(Number).sort((a, b) => a - b) : [];
  for (const n of numbers) {
    const at = join(dir, String(n));
    const prompt = readFileSync(join(at, "prompt.md"), "utf8");
    out.push(attemptOf(at, n, "builder", builderParts(prompt, unitId, feedbackFor.get(n)), prompt, unavailable));
  }
  const inspection = join(runDir, "inspection", unitId);
  if (existsSync(join(inspection, "prompt.md"))) {
    const prompt = readFileSync(join(inspection, "prompt.md"), "utf8");
    out.push(attemptOf(inspection, 1, "inspector", [part("standard_work", "Standard work (the inspector's instructions, with the ticket and criteria)", prompt)], prompt, unavailable));
  }
  return out.length === 0 ? { status: "not_recorded" } : { status: "available", attempts: out };
}
