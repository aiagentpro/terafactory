// Child-ticket decomposition station (W4-PLAN-002, FR-PLAN-01, design.md
// §6.3 step 2). Only an oversized ticket reaches it: the coding agent,
// planning inside its own session, writes a unit plan
// (factory/schema/contracts/unit-plan.schema.yaml) instead of code. The
// station validates it — schema, no placeholder, no manual gate, sibling
// references, no cycle — and only then creates the child tickets and
// their blocker links through the tracker adapter, dependencies first.
// Children re-enter the same loop; nothing here plans.

import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { insertUnderHeading } from "../services/backlog.ts";
import { parse as parseYaml } from "yaml";
import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { topoSort, type DependencyEdge } from "../branching/topo-sort.ts";
import { formatValidationErrors, sharedSchemaValidator } from "../schema/validator.ts";
import type { AcceptanceCriterion, Child, UnitPlan } from "../types/generated/unit-plan.ts";
import { UNIT_PLAN_BLOCK_FENCE } from "./unit-block.ts";

const UNIT_PLAN_SCHEMA = "contracts/unit-plan.schema.yaml";
// Where the agent writes the unit plan of an oversized ticket, at the root of its worktree, instead of code.
export const UNIT_PLAN_FILE = "unit-plan.yaml";
// A tracker write is one API call per child or link; 60s matches the loader's default adapter budget.
const TRACKER_ADAPTER_TIMEOUT_MS = 60_000;

// Text that means "not decided yet" — a plan carrying it is not a plan.
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\b(TBD|TBC|TODO|FIXME|XXX)\b/,
  /lorem ipsum/i,
  /\?\?\?/,
  /^\s*(\.\.\.|…)\s*$/,
  /<(?:[a-z]+[ _-])+[a-z]+>|<(?:placeholder|name|value|path|file|id|todo|tbd)>/i, // <fill in>, <placeholder> — not code generics like Option<T>
  /\[(fill|insert|add)[^\]]*\]/i,
];
// A text that opens as a note to come back to: "TODO: …", "TBD - …".
const PLACEHOLDER_NOTE = /^\s*(TBD|TBC|TODO|FIXME|XXX)\b\s*[:\u2013-]/;
// Words a placeholder may leave beside it and still be all the text says ("[Add item] here"); past them it is content.
const PLACEHOLDER_WORDS_LEFT = 1;
// The plan's prose a person reads: a placeholder there means it is not decided yet. Refs, ids and files are names, not prose.
const PROSE_FIELDS: ReadonlySet<string> = new Set(["title", "description", "given", "when", "then", "check"]);
// A human assertion is not a gate (FR-PLAN-01: "no manual gate").
// A check named for a person rather than a gate: "manual", "manual review", "human sign-off".
const MANUAL_CHECK = /^(manual|human|by hand)\b/i;
const MANUAL_GATE_PATTERNS: readonly RegExp[] = [
  /\bmanual(ly)?\s+(approv\w*|review\w*|verif\w*|check\w*|test\w*|sign[- ]?off|qa)\b/i,
  /\b(human|operator|reviewer|stakeholder|product owner)\s+(approves?|signs? off|confirms?|verif(y|ies)|accepts?)\b/i,
  /\bawaiting\s+approval\b/i,
];

export interface PlanProblem {
  /** JSON-pointer-ish location inside the plan, e.g. `/children/1/acceptance_criteria/0/then`. */
  readonly path: string;
  readonly problem: string;
}

export type PlanValidation = { readonly ok: true; readonly plan: UnitPlan; readonly order: readonly string[] } | { readonly ok: false; readonly problems: readonly PlanProblem[] };

/** The unit plan was rejected; no child ticket was created. */
export class DecompositionRejectedError extends Error {
  readonly failureMode = "unit_plan_invalid";
  constructor(readonly problems: readonly PlanProblem[]) {
    super(`unit plan rejected: ${problems.map((p) => `${p.path}: ${p.problem}`).join("; ")}`);
    this.name = "DecompositionRejectedError";
  }
}

/** A tracker write failed part-way; `created` lists the children that already exist, for recovery. */
export class TrackerWriteError extends Error {
  readonly failureMode = "tracker_error";
  constructor(
    detail: string,
    readonly created: readonly CreatedChild[],
  ) {
    super(detail);
    this.name = "TrackerWriteError";
  }
}

export interface CreatedChild {
  readonly ref: string;
  readonly key: string;
}

/** Where child tickets are created. The default writes through `tera_tracker_*`. */
export interface ChildTicketSink {
  create(child: Child, parent: string): Promise<string>;
  /** `childKey` is blocked by `dependencyKey`. */
  link(childKey: string, dependencyKey: string): Promise<void>;
  /** Puts a created child where the loop takes tickets from; absent when `create` already does. */
  start?(childKey: string): Promise<void>;
}

function stringsIn(value: unknown, path: string, out: { path: string; text: string }[]): void {
  if (typeof value === "string") out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((v, i) => stringsIn(v, `${path}/${i}`, out));
  else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) stringsIn(v, `${path}/${k}`, out);
}

/**
 * Text that is a placeholder and little else (ADR-097): "TBD", "<fill in>", "[Add item]". A sentence that only
 * mentions one ("Remove the TODO comments", "the [Add item] button opens the form") says something, so it is content.
 */
function placeholderOnly(text: string): boolean {
  if (!PLACEHOLDER_PATTERNS.some((p) => p.test(text))) return false;
  // "TODO: work out the probe" is a note that it is not decided, however long.
  if (PLACEHOLDER_NOTE.test(text)) return true;
  const left = PLACEHOLDER_PATTERNS.reduce((t, p) => t.replace(new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`), " "), text);
  return (left.match(/[\p{L}\p{N}]+/gu) ?? []).length <= PLACEHOLDER_WORDS_LEFT;
}

function semanticProblems(plan: UnitPlan): { problems: PlanProblem[]; order: readonly string[] } {
  const problems: PlanProblem[] = [];

  const texts: { path: string; text: string }[] = [];
  stringsIn(plan, "", texts);
  for (const { path, text } of texts) {
    // A predicted file is a path, where any placeholder ("<component name>.tsx") means the path is not known yet.
    const unknown = path.includes("/predicted_files/") ? PLACEHOLDER_PATTERNS.some((p) => p.test(text)) : PROSE_FIELDS.has(path.slice(path.lastIndexOf("/") + 1)) && placeholderOnly(text);
    if (unknown) problems.push({ path, problem: `placeholder text: ${JSON.stringify(text)}` });
  }
  // A check may name any gate, but never a person (FR-PLAN-01). What a criterion's given, when or then says may be
  // about people approving or reviewing: an approvals feature is behaviour, and only its check decides how it is proven.
  plan.children.forEach((child, ci) =>
    child.acceptance_criteria.forEach((ac: AcceptanceCriterion, ai) => {
      if (MANUAL_CHECK.test(ac.check) || MANUAL_GATE_PATTERNS.some((p) => p.test(ac.check))) problems.push({ path: `/children/${ci}/acceptance_criteria/${ai}/check`, problem: "manual gate — a human assertion is not a check" });
    }),
  );

  const refs = new Map<string, number>();
  const acIds = new Set<string>();
  plan.children.forEach((child, ci) => {
    if (refs.has(child.ref)) problems.push({ path: `/children/${ci}/ref`, problem: `duplicate ref ${child.ref}` });
    refs.set(child.ref, ci);
    child.acceptance_criteria.forEach((ac, ai) => {
      if (acIds.has(ac.ac_id)) problems.push({ path: `/children/${ci}/acceptance_criteria/${ai}/ac_id`, problem: `duplicate ac_id ${ac.ac_id}` });
      acIds.add(ac.ac_id);
    });
  });

  const edges: DependencyEdge[] = [];
  plan.children.forEach((child, ci) =>
    (child.depends_on ?? []).forEach((dep, di) => {
      if (dep === child.ref) problems.push({ path: `/children/${ci}/depends_on/${di}`, problem: "a child cannot depend on itself" });
      else if (!refs.has(dep)) problems.push({ path: `/children/${ci}/depends_on/${di}`, problem: `unknown sibling ref ${dep}` });
      else edges.push({ from: child.ref, to: dep, type: "depends_on" });
    }),
  );
  const sorted = topoSort([...refs.keys()], edges);
  if (sorted.cyclesDetected) problems.push({ path: "/children", problem: `dependency cycle among ${sorted.remaining.join(", ")}` });
  // A story changes only one built before it, so the earlier story's criteria are rewritten with it, never broken by it.
  else {
    const before = (ref: string): Set<string> => {
      const seen = new Set<string>();
      const walk = (r: string): void => { for (const d of plan.children[refs.get(r)!]!.depends_on ?? []) if (refs.has(d) && !seen.has(d)) { seen.add(d); walk(d); } };
      walk(ref);
      return seen;
    };
    plan.children.forEach((child, ci) =>
      (child.revises ?? []).forEach((r, ri) => {
        if (!before(child.ref).has(r.ref)) problems.push({ path: `/children/${ci}/revises/${ri}/ref`, problem: `${r.ref} is not a story ${child.ref} depends on: a story revises only one built before it` });
      }),
    );
  }
  return { problems, order: sorted.order };
}

/**
 * The plan as its agent meant it (ADR-097): its parent is the ticket being split, whatever it wrote there (`42`,
 * `"#42"`), and a ref, an ac_id or a dependency YAML read as a number is that number's text.
 */
function asWritten(raw: unknown, parentIdentifier: string): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const text = (v: unknown): unknown => (typeof v === "number" ? String(v) : v);
  const plan = raw as { children?: unknown };
  const children = Array.isArray(plan.children) ? plan.children.map((c: unknown) => {
    if (c === null || typeof c !== "object") return c;
    const child = c as { ref?: unknown; depends_on?: unknown; acceptance_criteria?: unknown };
    return {
      ...child, ...(child.ref !== undefined ? { ref: text(child.ref) } : {}),
      ...(Array.isArray(child.depends_on) ? { depends_on: child.depends_on.map(text) } : {}),
      ...(Array.isArray(child.acceptance_criteria) ? { acceptance_criteria: child.acceptance_criteria.map((a: unknown) => (a !== null && typeof a === "object" ? { ...(a as object), ...("ac_id" in (a as object) ? { ac_id: text((a as { ac_id: unknown }).ac_id) } : {}) } : a)) } : {}),
    };
  }) : plan.children;
  return { ...raw, parent: parentIdentifier, ...(children !== undefined ? { children } : {}) };
}

/**
 * Validates a unit plan for `parentIdentifier`: the unit-plan schema, then
 * no prose that is only a placeholder, no check naming a person, unique refs and ac_ids, depends_on naming siblings only, and
 * no cycle. On success returns the plan and a dependencies-first order.
 */
export async function validateUnitPlan(raw: unknown, parentIdentifier: string, terafactoryRoot: string): Promise<PlanValidation> {
  const doc = asWritten(raw, parentIdentifier);
  const schema = await sharedSchemaValidator(terafactoryRoot).validate(UNIT_PLAN_SCHEMA, doc);
  if (!schema.ok) {
    const lines = formatValidationErrors(schema.failure, doc).split("\n").slice(1);
    return { ok: false, problems: lines.map((l) => ({ path: l.trim().split(":")[0] ?? "<root>", problem: l.trim() })) };
  }
  const plan = doc as UnitPlan;
  const { problems, order } = semanticProblems(plan);
  return problems.length > 0 ? { ok: false, problems } : { ok: true, plan, order };
}

/** Reads a unit plan file (YAML or JSON). */
export function readUnitPlan(path: string): unknown {
  return parseYaml(readFileSync(path, "utf8"));
}

/**
 * Decomposes an oversized ticket: validates `doc`, then creates every child
 * (dependencies first) and every blocker link through `sink`. Throws
 * DecompositionRejectedError (nothing created) for an invalid plan and
 * TrackerWriteError (with the children already created) for a failed write.
 */
export async function decomposeTicket(opts: { readonly parentIdentifier: string; readonly doc: unknown; readonly sink: ChildTicketSink; readonly terafactoryRoot: string }): Promise<CreatedChild[]> {
  const validation = await validateUnitPlan(opts.doc, opts.parentIdentifier, opts.terafactoryRoot);
  if (!validation.ok) throw new DecompositionRejectedError(validation.problems);
  const byRef = new Map(validation.plan.children.map((c) => [c.ref, c]));
  const keys = new Map<string, string>();
  const created: CreatedChild[] = [];

  const guard = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      throw new TrackerWriteError(`${what}: ${err instanceof Error ? err.message : String(err)}`, [...created]);
    }
  };

  // topoSort orders a dependency before its dependents.
  for (const ref of validation.order) {
    const child = byRef.get(ref)!;
    await guard(`creating child ${ref}`, async () => {
      const key = await opts.sink.create(child, opts.parentIdentifier);
      keys.set(ref, key);
      created.push({ ref, key });
    });
  }
  for (const ref of validation.order) {
    for (const dep of byRef.get(ref)!.depends_on ?? []) {
      await guard(`linking ${ref} -> ${dep}`, () => opts.sink.link(keys.get(ref)!, keys.get(dep)!));
    }
  }
  // After every blocker link exists, so a child is never active before what it waits for is known.
  const start = opts.sink.start?.bind(opts.sink);
  if (start) for (const { ref, key } of created) await guard(`starting child ${ref}`, () => start(key));
  return created;
}

/** The child ticket body: readable criteria plus a fenced block the loop reads back (design §18 v2 unit fields). */
/** What a product plan says beside its stories: its stack, and which stories change an earlier one, by key. */
export function planNotes(plan: UnitPlan, children: readonly CreatedChild[]): { readonly stack?: NonNullable<UnitPlan["stack"]>; readonly revisions?: readonly { readonly key: string; readonly revises: string; readonly why: string }[] } {
  const keyOf = new Map(children.map((c) => [c.ref, c.key]));
  const revisions = plan.children.flatMap((c) => (c.revises ?? []).map((r) => ({ key: keyOf.get(c.ref) ?? c.ref, revises: keyOf.get(r.ref) ?? r.ref, why: r.why })));
  return { ...(plan.stack ? { stack: plan.stack } : {}), ...(revisions.length > 0 ? { revisions } : {}) };
}

export function renderChildDescription(child: Child, parent: string): string {
  const lines = [`Parent: ${parent}`, ""];
  if (child.description) lines.push(child.description.trim(), "");
  lines.push("Acceptance criteria:");
  for (const ac of child.acceptance_criteria) {
    lines.push(`- ${ac.ac_id} (${ac.priority}): Given ${ac.given}, when ${ac.when}, then ${ac.then}. Check: ${ac.check}${ac.check_ref ? ` (${ac.check_ref})` : ""}`);
  }
  const block = {
    predicted_files: child.predicted_files,
    risk: child.risk,
    ...(child.estimate ? { estimate: child.estimate } : {}),
    acceptance_criteria: child.acceptance_criteria,
  };
  lines.push("", `\`\`\`${UNIT_PLAN_BLOCK_FENCE}`, JSON.stringify(block, null, 2), "```");
  return lines.join("\n");
}

/** Creates children with `tera_tracker_create_issue` and links them with `tera_tracker_link_issues ... depends_on`. */
export function trackerChildSink(opts: { readonly trackerImpl: string; readonly projectKey: string; /** The state the loop takes tickets from; a child is moved there once created and linked. */ readonly activeState: string; readonly repoRoot: string; readonly terafactoryRoot?: string; readonly env?: NodeJS.ProcessEnv }): ChildTicketSink {
  const call = async (fn: string, args: string[]): Promise<Record<string, unknown>> => {
    try {
      const result = await callAdapter({
        category: "tracker",
        impl: opts.trackerImpl,
        fn,
        args,
        repoRoot: opts.repoRoot,
        timeoutMs: TRACKER_ADAPTER_TIMEOUT_MS,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.terafactoryRoot !== undefined ? { terafactoryRoot: opts.terafactoryRoot } : {}),
      });
      const parsed = result.parsed as Record<string, unknown> | undefined;
      if (parsed?.["ok"] !== true || result.exitCode !== 0) throw new Error(`${fn} failed: ${String(parsed?.["reason"] ?? "unparseable output")} (exit ${String(result.exitCode)})`);
      return parsed;
    } catch (err) {
      if (err instanceof AdapterError) throw new Error(`${fn} failed: ${err.message}`);
      throw err;
    }
  };
  return {
    async create(child, parent) {
      const out = await call("tera_tracker_create_issue", [opts.projectKey, "story", child.title, renderChildDescription(child, parent), parent]);
      const key = out["issue_key"];
      if (typeof key !== "string" || key.length === 0) throw new Error("tera_tracker_create_issue returned no issue_key");
      return key;
    },
    async link(childKey, dependencyKey) {
      await call("tera_tracker_link_issues", [childKey, dependencyKey, "depends_on"]);
    },
    async start(childKey) {
      await call("tera_tracker_transition", [childKey, opts.activeState]);
    },
  };
}

/**
 * Creates children as kanban.md cards under `activeState`: the
 * title, then description lines — parent, what to build, each acceptance
 * criterion with its check, the predicted files — and a `Blocked by:` line
 * per dependency, which the kanban tracker reads back as blockers.
 */
export function kanbanChildSink(opts: { readonly path: string; readonly keyPrefix: string; readonly activeState: string }): ChildTicketSink {
  const read = () => (existsSync(opts.path) ? readFileSync(opts.path, "utf8") : "");
  const oneLine = (text: string) => text.replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
  return {
    async create(child, parent) {
      const text = read();
      const used = [...text.matchAll(new RegExp(`\\[${opts.keyPrefix}-(\\d+)\\]`, "g"))].map((m) => Number(m[1]));
      const key = `${opts.keyPrefix}-${Math.max(0, ...used) + 1}`;
      const card = [
        `- [${key}] ${oneLine(child.title)}`,
        `  Parent: ${parent}`,
        // kanban.md has no epics of its own: the Backlog groups cards by this line (ADR-109).
        ...(child.epic ? [`  Epic: ${oneLine(child.epic)}`] : []),
        ...(child.description ? child.description.trim().split("\n").map((l) => `  ${oneLine(l)}`).filter((l) => l.trim() !== "") : []),
        ...child.acceptance_criteria.map((ac) => `  ${ac.ac_id}: given ${oneLine(ac.given)}, when ${oneLine(ac.when)}, then ${oneLine(ac.then)} (check: ${ac.check}).`),
        `  Files: ${child.predicted_files.join(", ")}`,
      ];
      const lines = text.split("\n");
      insertUnderHeading(lines, opts.activeState, card);
      atomicWriteFileSync(opts.path, lines.join("\n"));
      return key;
    },
    async link(childKey, dependencyKey) {
      const lines = read().split("\n");
      const at = lines.findIndex((l) => l.startsWith(`- [${childKey}]`));
      if (at === -1) throw new Error(`${childKey} is not in ${opts.path}`);
      let end = at + 1;
      while (end < lines.length && /^ {2,}\S/.test(lines[end]!)) end++;
      const existing = lines.slice(at + 1, end).findIndex((l) => /^\s+Blocked by:/i.test(l));
      if (existing === -1) lines.splice(end, 0, `  Blocked by: ${dependencyKey}`);
      else lines[at + 1 + existing] = `${lines[at + 1 + existing]}, ${dependencyKey}`;
      atomicWriteFileSync(opts.path, lines.join("\n"));
    },
  };
}
