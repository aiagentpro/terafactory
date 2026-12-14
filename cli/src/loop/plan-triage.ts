// A product plan's reading of its description (ADR-109): the planning agent
// writes `plan-triage.yaml` at the workspace root before anything else
//. Read as software, the plan follows and the reading is recorded
// with it; read as no software, the loop records plan.triaged and nothing is
// planned until the person edits the description or confirms the words as
// they are. The loop reads it here and never commits it.

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";

import { redactText } from "../harness/redaction.ts";
import { formatValidationErrors, sharedSchemaValidator } from "../schema/validator.ts";
import type { PlanTriage } from "../types/generated/plan-triage.ts";
import type { PayloadPlanTriaged } from "../types/generated/events/plan-triaged.ts";

export const PLAN_TRIAGE_FILE = "plan-triage.yaml";
const SCHEMA = "contracts/plan-triage.schema.yaml";

/** The reading as recorded: every text redacted. */
export type TriageRead =
  /** Software to build: how the plan serves what was asked. */
  | { readonly kind: "software"; readonly reason: string }
  | { readonly kind: "triage"; readonly triage: PayloadPlanTriaged }
  | { readonly kind: "invalid"; readonly why: string };

export async function readTriage(path: string, terafactoryRoot: string): Promise<TriageRead> {
  let doc: unknown;
  try {
    doc = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    return { kind: "invalid", why: `${PLAN_TRIAGE_FILE} is not YAML (${(err as Error).message.split("\n")[0]})` };
  }
  const valid = await sharedSchemaValidator(terafactoryRoot).validate(SCHEMA, doc);
  if (!valid.ok) return { kind: "invalid", why: redactText(formatValidationErrors(valid.failure, doc).split("\n").slice(1).join("; ").trim()) };
  const t = doc as PlanTriage;
  if (t.kind === "software") return { kind: "software", reason: redactText(t.reason.trim()) };
  if (t.kind === "unclear" && !t.questions) return { kind: "invalid", why: "an unclear description needs the questions whose answers would let it be planned" };
  return {
    kind: "triage",
    triage: {
      kind: t.kind, reason: redactText(t.reason.trim()),
      ...(t.suggested_description ? { suggested_description: redactText(t.suggested_description.trim()) } : {}),
      ...(t.questions ? { questions: t.questions.map((q) => redactText(q.trim())) as NonNullable<PayloadPlanTriaged["questions"]> } : {}),
      ...(t.assumptions ? { assumptions: t.assumptions.map((a) => ({ question: redactText(a.question.trim()), answer: redactText(a.answer.trim()) })) as NonNullable<PayloadPlanTriaged["assumptions"]> } : {}),
    },
  };
}
