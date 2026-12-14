// The builder's stop (ADR-072 D4, ADR-093, FR-EXEC-02, design.md §6): a
// builder with no way to proceed without a person writes `cannot-build.yaml`
// at the workspace root instead of a change: a category from the vocabulary,
// every question, and what it looked at first. The loop reads it, never
// commits it, and halts the unit `ticket_not_buildable` with the questions
// for Needs a person, unless it objects to the inspector's proofs, which go
// back to the inspector once. A stop that does not validate goes
// back to the agent once with why.

import { readFileSync } from "node:fs";
import type { ErrorObject } from "ajv";
import { parse as parseYaml } from "yaml";

import { redactText } from "../harness/redaction.ts";
import { formatValidationErrors, sharedSchemaValidator } from "../schema/validator.ts";
import type { CannotBuild } from "../types/generated/cannot-build.ts";
import type { Question } from "../types/generated/events/unit-halted.ts";
import { QUESTION_CATEGORIES, questionCategoryTitle } from "./question-category.ts";

export const CANNOT_BUILD_FILE = "cannot-build.yaml";
const SCHEMA = "contracts/cannot-build.schema.yaml";
// How much of a malformed refusal is carried into the halt, so a person still reads what the agent meant.
const RAW_MAX_CHARS = 500;

/** A stop as the loop read it: valid, with the question it asks, or not, with why. Every text is redacted. */
export type StopRead =
  | { readonly kind: "stop"; readonly question: Question; readonly detail: string }
  | { readonly kind: "invalid"; readonly why: string; readonly detail: string };

/**
 * Reads the stop at `path`. A valid one gives its question (category,
 * questions, what was looked at) and the halt detail; one that is not YAML or
 * not valid gives why, for the agent's one more turn, and the detail a halt
 * keeps if it stops anyway: its text and why it is malformed.
 */
export async function readStop(path: string, terafactoryRoot: string): Promise<StopRead> {
  const raw = readFileSync(path, "utf8");
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (err) {
    const why = `${CANNOT_BUILD_FILE} is not YAML (${(err as Error).message.split("\n")[0]})`;
    // An agent's unquoted colon is not a reason to lose what it meant: read its fields from the text.
    const read = refusalFromText(raw);
    if (read) return { kind: "invalid", why: redactText(why), detail: redactText(`the agent could not build the ticket as written: ${read.reason}${read.conflicts_with ? ` (conflicts with ${read.conflicts_with})` : ""}`) };
    return { kind: "invalid", why: redactText(why), detail: redactText(`the agent declined to build the ticket in a ${CANNOT_BUILD_FILE} that is not YAML (${(err as Error).message}): ${raw.trim().slice(0, RAW_MAX_CHARS)}`) };
  }
  const valid = await sharedSchemaValidator(terafactoryRoot).validate(SCHEMA, doc);
  if (!valid.ok) {
    const why = formatValidationErrors(valid.failure, doc).split("\n").slice(1).join("; ").trim();
    return { kind: "invalid", why: redactText(stopProblems(valid.failure.errors)), detail: redactText(`the agent declined to build the ticket in a malformed ${CANNOT_BUILD_FILE} (${why}): ${raw.trim().slice(0, RAW_MAX_CHARS)}`) };
  }
  const stop = doc as CannotBuild;
  const clean = (xs: readonly string[]): [string, ...string[]] => xs.map((x) => redactText(x.trim())) as [string, ...string[]];
  const question: Question = { category: stop.category, questions: clean(stop.questions), looked_at: clean(stop.looked_at) };
  const conflict = stop.conflicts_with ? ` (conflicts with ${stop.conflicts_with.trim()})` : "";
  const asked = question.questions.map((q, i) => `${i + 1}. ${q}`).join(" ");
  return { kind: "stop", question, detail: redactText(`the agent needs an answer (${questionCategoryTitle(stop.category)}): ${`${stop.reason.trim()}${conflict}`.replace(/[.\s]+$/, "")}. Questions: ${asked}`) };
}

/** What is wrong with a stop, in the words the agent is sent back: a missing field by name, a category by the vocabulary. */
function stopProblems(errors: readonly ErrorObject[]): string {
  const problems = errors.map((e) => {
    if (e.keyword === "required") return `${String((e.params as { missingProperty?: unknown }).missingProperty)} is missing`;
    if (e.instancePath === "/category") return `category must be one of ${QUESTION_CATEGORIES.join(", ")}`;
    if (e.instancePath === "/schema_version") return "schema_version must be 2";
    return `${e.instancePath || "the file"} ${e.message ?? "is not valid"}`;
  });
  return [...new Set(problems)].join("; ");
}

/**
 * A refusal's `reason` and `conflicts_with` read from its text when it is not
 * valid YAML: `reason:` with a folded or literal block, or on its line, and
 * `conflicts_with:` to the end of its line. Null when no reason is there.
 */
export function refusalFromText(raw: string): { readonly reason: string; readonly conflicts_with?: string } | null {
  const lines = raw.split("\n");
  const at = lines.findIndex((l) => /^reason:/.test(l));
  if (at === -1) return null;
  const inline = lines[at]!.replace(/^reason:\s*/, "").replace(/^[>|][-+]?\s*$/, "").trim();
  const block: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^\S/.test(l)) break;
    block.push(l.trim());
  }
  const reason = [inline, ...block].filter((x) => x !== "").join(" ").replace(/^["']|["']$/g, "").trim();
  if (reason === "") return null;
  const conflict = lines.find((l) => /^conflicts_with:/.test(l))?.replace(/^conflicts_with:\s*/, "").trim();
  return { reason, ...(conflict ? { conflicts_with: conflict } : {}) };
}
