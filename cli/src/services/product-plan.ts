// A new product planned from its description (FR-GREEN-02, J15, ADR-105 §3): the description becomes one planning unit in the factory's own
// queue. The project's agent reads it and writes a unit plan, as for an
// oversized ticket; the loop validates it (criteria that name their checks, no
// placeholder, no cycle) and raises its stories in the team's tracker under
// their epics, every one waiting in the backlog until the Product Owner
// approves the plan, which sends the walking skeleton (ADR-109). A description
// that asks for no software is read as such and nothing is planned. The same
// description plans once.

import { createHash } from "node:crypto";

import { enqueue, PLAN_CONFIRMED_LABEL, PLAN_LABEL, PLAN_UNIT_PREFIX } from "../loop/factory-queue.ts";
import { loadFactoryEvents } from "../readmodel/load.ts";
import { UNIT_PLAN_FILE } from "../loop/decompose.ts";
import { PLAN_TRIAGE_FILE } from "../loop/plan-triage.ts";
import { loadStationSkill, renderStationSkill, shippedSkillDir } from "../stations/skill.ts";
import type { PayloadPlanTriaged } from "../types/generated/events/plan-triaged.ts";
import type { PayloadUnitDecomposed } from "../types/generated/events/unit-decomposed.ts";
import { storyDetail, type StoryCriterion } from "./plan-review.ts";

// A description is a brief, not a specification; past this it is a document to attach.
export const MAX_DESCRIPTION_CHARS = 20_000;
// Shorter than this, the agent has too little to plan stories from.
export const MIN_DESCRIPTION_CHARS = 40;

export interface ProductPlanStart {
  readonly unit: string;
  /** False when the same description was planned before: nothing is queued again. */
  readonly queued: boolean;
}

export class ProductPlanError extends Error {
  readonly failure_mode = "control.intake_failed";
}

/** The planning unit's id: content-addressed, so the same description is the same unit (FR-INTAKE-01); a confirmed one is its own unit, and so is each planning after a discarded one (`round`). */
export const planUnitId = (description: string, confirmed = false, round = 0): string => `${PLAN_UNIT_PREFIX}${createHash("sha256").update(`${description.trim()}${confirmed ? "\n#confirmed" : ""}${round > 0 ? `\n#again-${round}` : ""}`).digest("hex").slice(0, 10).toUpperCase()}`;

// Past this many stories a plan groups them into epics; fewer read as one list.
const EPIC_GROUPING_STORIES = 6;

/**
 * What the planning unit asks of the agent: first whether the description
 * asks for software at all (ADR-109), then a unit plan of the product's
 * stories, the walking skeleton first, grouped into epics, and no code.
 * `confirmed`: the person said these words are what to build.
 */
export function planDescription(product: string, description: string, stack: string | undefined, confirmed = false, o: { /** The project already has code: its stories build on it, with no walking skeleton (ADR-111). */ readonly existing?: boolean; /** Who asked for it, and where, for the plan's record. */ readonly requested?: string } = {}): string {
  const on = stack ? `on ${stack}, the stack the Engineering Lead declared` : "on the stack the description names, or the simplest one that fits it";
  const triage = confirmed
    ? ["The person who wrote the description confirmed it is the software to build: plan it as written.", ""]
    : [
      `Read the description first, and before anything else write \`${PLAN_TRIAGE_FILE}\` at the workspace root with how you read it, whatever you find; a plan written without it is sent back. terafactory builds and certifies software; it does not answer questions or do tasks by hand. Write \`schema_version: 1\`, a \`kind\` and a \`reason\`, one or two sentences to the person:`,
      "",
      "- `kind: software` when the description asks for software to be built: the `reason` says how your plan serves what they asked. Then write the plan below.",
      "- `kind: research` when it asks a question to research or a task to do by hand (find customers, look through a website, compare vendors, write a report), even when it would also be served by software: the `reason` says why no product is planned. Add `suggested_description` when software would serve what they asked (a tool that keeps the findings, tracks the work or automates it): that product in their terms, as a description they can edit and plan. Write no plan.",
      `- \`kind: unclear\` when it is too unclear to plan stories from: \`questions\`, at most three, whose answers would let you plan it. Add \`suggested_description\`: the product as you would plan it, ${o.existing ? "building on what the project's code does now, " : ""}each question answered with the simplest reasonable assumption, in their terms as a description they can edit and plan; and \`assumptions\`, one per question, each its \`question\` and the \`answer\` you assumed. Write no plan.`,
      "",
      "Read as software, plan it:",
      "",
    ];
  return [
    `Plan ${product} from the description below as the team's backlog. Write no code.`,
    "",
    ...triage,
    `Write \`${UNIT_PLAN_FILE}\` at the workspace root, one child per story.`,
    "",
    `- At its top, \`stack\`: the \`name\` of the stack the plan builds on and its \`source\`: \`declared\` when the Engineering Lead declared it, ${o.existing ? "\`code\` when it is what the project's code already uses, " : ""}\`described\` when the description names it, else \`assumed\`.`,
    o.existing
      ? "- This project already has code: read it first, and plan stories that build on what it does now. There is no walking skeleton; the first child is the story the others build on, if any."
      : `- The first child is the walking skeleton, ${on}: the smallest application that builds, runs its tests in CI and serves one working path end to end, with a README that says how to run it. Every other child depends on it.`,
    "- Each other child is one story a person can review in one sitting, in the order the product needs them: what a story builds on comes first (depends_on).",
    `- With more than ${EPIC_GROUPING_STORIES} stories, give each child an \`epic\`: the title of the capability it belongs to (for example "Sign-in and accounts"), shared by every story of that capability${o.existing ? "" : "; the walking skeleton's epic is \"Foundation\""}.`,
    "- Each story's acceptance criteria say given, when and then, each naming the check that proves it.",
    "- No story may make an earlier story's criterion false: stories are built and certified in turn, and every earlier test keeps running. Before you write the plan, read each story's criteria against every story before it. Write the earlier story to fit what comes later; or, when a later story must change what an earlier one does, give it `revises`: each earlier story's `ref` (one it depends on) and `why`, and rewrite the earlier criterion it changes among its own.",
    "- Plan only what the description asks for; say what it leaves open in the story it affects, never as a placeholder: each assumption you make on its own line of that story's description, beginning `Assumed:`, so the person reviewing the plan sees them listed.",
    "",
    ...(o.requested ? [`Asked for ${o.requested}.`, ""] : []),
    "The description:",
    "",
    ...description.trim().split("\n").map((l) => `> ${l}`),
  ].join("\n");
}

/** Queues the planning unit for `description`, once; refused when it is too short to plan from or too long for a brief. */
export function startProductPlan(root: string, o: { readonly product: string; readonly description: string; readonly stack?: string; readonly activeState: string; /** The person confirmed these words are what to build, after a plan read them as none (ADR-109). */ readonly confirmed?: boolean; readonly existing?: boolean; readonly requested?: string }): ProductPlanStart {
  const text = o.description.trim();
  if (text.length < MIN_DESCRIPTION_CHARS) throw new ProductPlanError(`say what the product is for, who uses it and what it must do: ${MIN_DESCRIPTION_CHARS} characters at least`);
  if (text.length > MAX_DESCRIPTION_CHARS) throw new ProductPlanError(`a description is at most ${MAX_DESCRIPTION_CHARS} characters: put the rest in the repository as a document and refer to it`);
  const confirmed = o.confirmed === true;
  // Words whose plan was discarded, or read as no product and sent again, are read afresh, as a unit of their own.
  const events = loadFactoryEvents(root);
  const answered = new Set([...discardedPlans(events), ...events.filter((e) => e.type === "plan.triaged" && typeof e.unit_id === "string").map((e) => e.unit_id!)]);
  let round = 0;
  while (answered.has(planUnitId(text, confirmed, round))) round++;
  const unit = planUnitId(text, confirmed, round);
  const queued = enqueue(root, { identifier: unit, title: `Plan ${o.product} from its description`, description: planDescription(o.product, text, o.stack, confirmed, { ...(o.existing ? { existing: true } : {}), ...(o.requested ? { requested: o.requested } : {}) }), labels: confirmed ? [PLAN_LABEL, PLAN_CONFIRMED_LABEL] : [PLAN_LABEL] }, o.activeState);
  return { unit, queued };
}

/** Where the latest product plan stands, for the board (ADR-109). */
export type ProductPlanStatus =
  | { readonly kind: "none" }
  /** The description read as no product: the planner's reading, to edit or confirm. */
  | { readonly kind: "triaged"; readonly unit: string; readonly reading: "research" | "unclear"; readonly reason: string; readonly description?: string; readonly suggested_description?: string; readonly questions?: readonly string[];
    /** What the suggested description assumed for each question, for the person to check. */
    readonly assumptions?: readonly { readonly question: string; readonly answer: string }[] }
  /** Stories raised and waiting: approving the plan sends the walking skeleton. */
  | { readonly kind: "proposed"; readonly unit: string; readonly skeleton: string; readonly stories: number; readonly epics: readonly { readonly title: string; readonly stories: number }[];
    /** The words asked, and how the agent read them, so the plan is reviewed against what was asked; absent on plans recorded before . */
    readonly description?: string; readonly reading?: string;
    /** Each story by its key and title, in the plan's order, with its epic: what approving commits to (ADR-109). */
    readonly items?: readonly PlanItem[];
    /** The stack the plan builds on and where it came from. */
    readonly stack?: { readonly name: string; readonly source: "declared" | "described" | "code" | "assumed" };
    /** Stories that change what an earlier one does, and why, for the Product Owner to read before approving. */
    readonly revisions?: readonly { readonly key: string; readonly revises: string; readonly why: string }[] }
  /** Its stories, each with whether it was sent, for the panel that follows the plan once approved. */
  | { readonly kind: "approved"; readonly unit: string; readonly skeleton: string; readonly items?: readonly PlanItem[] }
  /** Being written now, or waiting for the line to take it: the words asked, and since when the agent has had them. */
  | { readonly kind: "planning"; readonly unit: string; readonly description?: string; readonly since?: string;
    /** Where the writing of it stands, from the planning unit's own events. */
    readonly progress?: PlanningProgress }
  /** Thrown away before it was approved, its stories with it: the words asked, to plan again. */
  | { readonly kind: "discarded"; readonly unit: string; readonly stories: number; readonly description?: string };

interface PlanEvent { readonly type: string; readonly unit_id?: string | null; readonly payload: unknown }

/** A plan being written, step by step, as the person waiting for it reads it. */
export interface PlanningProgress {
  /** Waiting for a worker; reading the description; writing the stories; the loop checking what was written. */
  readonly step: "waiting" | "reading" | "writing" | "checking";
  /** Times the plan was sent back for the agent to correct. */
  readonly corrections: number;
  /** What the agent is doing now, in fixed words: its activity's own text is a transcript, read only with that right. */
  readonly doing?: string;
  /** The median time this project's earlier plans took, start to answer, when there were any. */
  readonly usual_ms?: number;
}

// What a line of the agent's activity says it is doing, without quoting it.
function doingOf(kind: string, text: string): { readonly step?: "reading" | "writing"; readonly words: string } {
  if (text.includes(PLAN_TRIAGE_FILE)) return { step: "reading", words: "writing down how it read your description" };
  if (text.includes(UNIT_PLAN_FILE)) return { step: "writing", words: "writing the stories and their acceptance criteria" };
  if (kind === "file_change") return { words: "writing" };
  if (kind === "command" || kind === "tool_call") return { words: "looking through the project" };
  return { words: "thinking it through" };
}

// How many of this project's last plans the usual time is taken from.
const USUAL_PLANS = 10;

/** Where `unit`'s plan stands while it is written, and how long this project's plans usually take. */
export function planningProgress(events: readonly (PlanEvent & { readonly ts?: string })[], unit: string): PlanningProgress {
  let step: PlanningProgress["step"] = "waiting";
  let corrections = 0;
  let doing: string | undefined;
  for (const e of events) {
    if (e.unit_id !== unit) continue;
    if (e.type === "attempt.started") { step = corrections > 0 ? "writing" : "reading"; doing = undefined; }
    else if (e.type === "attempt.feedback") corrections++;
    else if (e.type === "attempt.finished") { step = "checking"; doing = undefined; }
    else if (e.type === "harness.activity" && step !== "checking") {
      const p = e.payload as { kind?: string; text?: string };
      const d = doingOf(p.kind ?? "", p.text ?? "");
      doing = d.words;
      if (d.step === "writing" || (d.step === "reading" && step === "waiting")) step = d.step;
    }
  }
  // From each earlier plan's first start to its answer.
  const started = new Map<string, number>();
  const took: number[] = [];
  for (const e of events) {
    if (!e.unit_id?.startsWith(PLAN_UNIT_PREFIX) || e.unit_id === unit || !e.ts) continue;
    if (e.type === "attempt.started" && !started.has(e.unit_id)) started.set(e.unit_id, Date.parse(e.ts));
    if ((e.type === "unit.decomposed" || e.type === "plan.triaged") && started.has(e.unit_id)) took.push(Date.parse(e.ts) - started.get(e.unit_id)!);
  }
  const last = took.slice(-USUAL_PLANS).sort((a, b) => a - b);
  const usual = last.length > 0 ? last[Math.floor(last.length / 2)] : undefined;
  return { step, corrections, ...(doing ? { doing } : {}), ...(usual !== undefined && usual > 0 ? { usual_ms: usual } : {}) };
}

// A planning unit in one of these has stopped: a person sees it in Needs a person, and it is not being written.
const NOT_WRITING = new Set(["halted", "superseded", "released"]);

/**
 * The plan being written now, if any: the newest planning unit,
 * queued or on the line, with no reading or plan yet and not stopped, when
 * it is newer than the last answer. `queued` is the factory queue's work and
 * `stateOf` a unit's state on the board. The board shows it in place of the
 * last answer, so a reload never offers to plan again while one is written.
 */
export function planInProgress(events: readonly (PlanEvent & { readonly ts?: string })[], queued: readonly { readonly identifier: string; readonly description: string }[], stateOf: (unit: string) => string | undefined): Extract<ProductPlanStatus, { kind: "planning" }> | null {
  const answered = new Set(events.filter((e) => (e.type === "plan.triaged" || e.type === "unit.decomposed") && typeof e.unit_id === "string").map((e) => e.unit_id!));
  const lastAnswer = [...events].reverse().find((e) => (e.type === "plan.triaged" || e.type === "unit.decomposed") && typeof e.unit_id === "string" && e.unit_id.startsWith(PLAN_UNIT_PREFIX))?.ts ?? "";
  const firstSeen = new Map<string, string>();
  for (const e of events) if (typeof e.unit_id === "string" && e.unit_id.startsWith(PLAN_UNIT_PREFIX) && !firstSeen.has(e.unit_id)) firstSeen.set(e.unit_id, e.ts ?? "");
  const words = new Map(queued.map((q) => [q.identifier, describedIn(q.description)]));
  const open = queued.map((q) => q.identifier).filter((u) => u.startsWith(PLAN_UNIT_PREFIX) && !answered.has(u) && !NOT_WRITING.has(stateOf(u) ?? ""));
  // Not yet taken by the line is newest of all; else the latest the line took after the last answer.
  const waiting = open.filter((u) => !firstSeen.has(u)).at(-1);
  const taken = open.filter((u) => firstSeen.has(u) && firstSeen.get(u)! > lastAnswer).sort((a, b) => firstSeen.get(a)!.localeCompare(firstSeen.get(b)!)).at(-1);
  const unit = waiting ?? taken;
  if (!unit) return null;
  const description = words.get(unit);
  return { kind: "planning", unit, ...(description ? { description } : {}), ...(unit === taken ? { since: firstSeen.get(unit)! } : {}) };
}

/** The planning units a person discarded. */
export function discardedPlans(events: readonly PlanEvent[]): ReadonlySet<string> {
  return new Set(events.filter((e) => e.type === "operator_action" && (e.payload as { action?: string }).action === "discard_plan" && typeof e.unit_id === "string").map((e) => e.unit_id!));
}

/**
 * The latest plan's standing from the event log: its reading when it found no
 * product, else its stories waiting until the walking skeleton (its first
 * story, which every other depends on) is taken, which approves it.
 */
export function productPlanStatus(events: readonly PlanEvent[], taken: (key: string) => boolean): ProductPlanStatus {
  const last = [...events].reverse().find((e) => (e.type === "plan.triaged" || e.type === "unit.decomposed") && typeof e.unit_id === "string" && e.unit_id.startsWith(PLAN_UNIT_PREFIX));
  if (!last) return { kind: "none" };
  const unit = last.unit_id!;
  if (last.type === "plan.triaged") {
    const t = last.payload as PayloadPlanTriaged;
    return { kind: "triaged", unit, reading: t.kind, reason: t.reason, ...(t.description ? { description: t.description } : {}), ...(t.suggested_description ? { suggested_description: t.suggested_description } : {}), ...(t.questions ? { questions: t.questions } : {}), ...(t.assumptions ? { assumptions: t.assumptions } : {}) };
  }
  const d = last.payload as PayloadUnitDecomposed;
  if (discardedPlans(events).has(unit)) return { kind: "discarded", unit, stories: d.children.length, ...(d.description ? { description: d.description } : {}) };
  const skeleton = d.children[0].key;
  if (taken(skeleton)) return { kind: "approved", unit, skeleton };
  return { kind: "proposed", unit, skeleton, stories: d.children.length, epics: (d.epics ?? []).map((e) => ({ title: e.title, stories: e.keys.length })), ...(d.description ? { description: d.description } : {}), ...(d.reading ? { reading: d.reading } : {}), ...(d.stack ? { stack: d.stack } : {}), ...(d.revisions && d.revisions.length > 0 ? { revisions: d.revisions } : {}) };
}

/** A plan recorded before its words were still quotes them, from the planning unit's own ticket text, read by `ticketOf`. */
export function withAskedWords(status: ProductPlanStatus, ticketOf: (unit: string) => string): ProductPlanStatus {
  if ((status.kind !== "proposed" && status.kind !== "discarded" && status.kind !== "triaged") || status.description) return status;
  const words = describedIn(ticketOf(status.unit));
  return words ? { ...status, description: words } : status;
}

/** The description a planning unit's text quotes, as the person wrote it: the lines after "The description:", unquoted. */
export function describedIn(planText: string): string {
  const at = planText.indexOf("The description:");
  if (at === -1) return "";
  return planText.slice(at).split("\n").filter((l) => l.startsWith(">")).map((l) => l.replace(/^> ?/, "")).join("\n").trim();
}

// terafactory's standard work for planning a product (ADR-109): how to split, write criteria and keep to scope.
const PLANNING_SKILL = "product-planning";

/** The planning skill as a planning ticket's standard work, for `product`; its digest names the version in the prompt. */
export function planningStandardWork(product: string): { readonly title: string; readonly text: string } {
  return { title: "Planning a product", text: renderStationSkill(loadStationSkill(shippedSkillDir(PLANNING_SKILL)), { product }).trim() };
}

/** The plan waiting for review, with its stories' keys, when the latest plan is one. */
export function planInReview(events: readonly PlanEvent[], taken: (key: string) => boolean): { readonly unit: string; readonly keys: ReadonlySet<string> } | null {
  const status = productPlanStatus(events, taken);
  if (status.kind !== "proposed") return null;
  const d = [...events].reverse().find((e) => e.type === "unit.decomposed" && e.unit_id === status.unit)?.payload as PayloadUnitDecomposed | undefined;
  return d ? { unit: status.unit, keys: new Set(d.children.map((c) => c.key)) } : null;
}

/** A plan's story as the review and the approved plan's panel list it. */
export interface PlanItem {
  readonly key: string;
  readonly title: string;
  readonly epic: string | null;
  /** The stories it waits for. */
  readonly after?: readonly string[];
  /** Sent to the line: taken on a pass once the stories it waits for are done. */
  readonly sent?: boolean;
  /** For review: what it does, its criteria and the assumptions made for it. */
  readonly about?: string;
  readonly criteria?: readonly StoryCriterion[];
  readonly assumptions?: readonly string[];
}

/** A story's ticket as the backlog reads it, or as the line recorded it once taken. */
export interface PlanTicket { readonly title: string; readonly description?: string | null; readonly sent?: boolean }

/**
 * The plan with its stories, in the plan's order, from their tickets: for
 * review, each with what it does, its criteria and assumptions; once
 * approved, each with whether it was sent. A story no ticket names keeps its key.
 */
export function withStories(status: ProductPlanStatus, events: readonly PlanEvent[], ticketOf: (key: string) => PlanTicket | undefined): ProductPlanStatus {
  if (status.kind !== "proposed" && status.kind !== "approved") return status;
  const d = [...events].reverse().find((e) => e.type === "unit.decomposed" && e.unit_id === status.unit)?.payload as PayloadUnitDecomposed | undefined;
  if (!d) return status;
  const epicOf = new Map((d.epics ?? []).flatMap((e) => e.keys.map((k) => [k, e.title] as const)));
  const items = d.children.map((c): PlanItem => {
    const t = ticketOf(c.key);
    const detail = t?.description ? storyDetail(t.description) : null;
    const base = { key: c.key, title: t?.title ?? c.key, epic: epicOf.get(c.key) ?? null, ...(detail && detail.after.length > 0 ? { after: detail.after } : {}) };
    if (status.kind === "approved") return { ...base, ...(t?.sent ? { sent: true } : {}) };
    return { ...base, ...(detail ? { about: detail.about, criteria: detail.criteria, assumptions: detail.assumptions } : {}) };
  });
  return { ...status, items };
}
