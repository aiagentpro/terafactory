// Drafting acceptance criteria from a ticket (FR-PLAN-02,
// design.md §13.5): the project's own agent reads the ticket and the
// repository in a read-only session on a throwaway worktree and answers with
// criteria in the loop's own line format, each naming the check and test that
// will prove it. The draft is approved as written when it carries every
// criterion the ticket states itself; nothing here builds or writes to the
// ticket.


import { HOLDOUT_TEST_GATE, isHoldoutGate } from "../loop/proof-methods.ts";
import { criteriaFromDescription } from "../loop/traceability.ts";
import { statedCriteria } from "../loop/ticket-criteria.ts";
import { askReadOnly, type ReadOnlyAgent } from "./agent-draft.ts";
import { loadStationSkill, renderStationSkill, StationSkillError, type StationSkill } from "../stations/skill.ts";
import type { LoadedConfig } from "../config/config-loader.ts";
import { COMMAND_GATE_PREFIX } from "../config/checks.ts";
import type { WorkCriterion } from "./control.ts";
import { MAX_CRITERIA } from "./criteria-limit.ts";

export interface DraftTicket {
  readonly key: string;
  readonly title: string;
  readonly description: string | null;
}

/** A line read as one of the ticket's own criteria that the drafter says is not one: a heading, a link, a note. */
export interface SetAsideLine {
  readonly line: number;
  readonly text: string;
  readonly why: string;
}

export type CriteriaDraft =
  /** `unprovable`: drafted criteria no proof method can prove, set aside so the provable ones go on (ADR-097). */
  | { readonly ok: true; readonly criteria: readonly WorkCriterion[]; readonly drafted_by: string; readonly set_aside: readonly SetAsideLine[]; readonly unprovable?: readonly { readonly id: string; readonly why: string }[] }
  /** `criteria` is the draft that fell short, for a person to finish by hand. */
  | { readonly ok: false; readonly detail: string; readonly criteria?: readonly WorkCriterion[]; readonly drafted_by?: string };

/** What may prove a criterion in this project (ADR-070, ADR-071). */
export interface ProofOffer {
  /** The required checks a criterion may name. */
  readonly checks: readonly string[];
  /** Those of them that write a per-test report, so a test named in them can be judged. */
  readonly reported: readonly string[];
  /** The project declares an inspector: the holdout methods prove criteria and no test is named; without one the builder's named tests do. */
  readonly inspected: boolean;
}

/** The proof the policy offers: its required checks, those that report each test, and whether an inspector is declared. */
export function proofOffer(config: Pick<LoadedConfig, "certify" | "project" | "factory">): ProofOffer {
  const checks = config.certify.required_gates;
  const reported = checks.filter((g) => Object.hasOwn(config.certify.ci_reports, g)
    || (g.startsWith(COMMAND_GATE_PREFIX) && Object.hasOwn(config.project.commands, g.slice(COMMAND_GATE_PREFIX.length)) && config.project.commands[g.slice(COMMAND_GATE_PREFIX.length)]!.report !== undefined));
  return { checks, reported, inspected: config.factory.stations.some((st) => st.role === "inspector") };
}

/**
 * Why criterion `id` cannot be proven as it names its proof, or undefined
 * when it can: a holdout method with no inspector to run it, a check the
 * project does not run, a test named before the code exists when an
 * inspector proves criteria, or a test in a check that reports no tests.
 */
export function proofProblem(id: string, check: string, test: string | undefined, offer: ProofOffer): string | undefined {
  if (isHoldoutGate(check)) return offer.inspected ? undefined : `${id} names ${check}, but the project has no inspector to prove it; name a check and its test`;
  if (!offer.checks.includes(check)) return `${id} names ${check}, which is ${offer.inspected ? "neither a holdout method nor " : "not "}one of the project's checks`;
  if (test === undefined) return undefined;
  if (offer.inspected) return `${id} names the test "${test}"; name the method only`;
  if (!offer.reported.includes(check)) return `${id} names the test "${test}" in ${check}, which writes no test report, so the test could not be checked; name the check alone or declare its report`;
  return undefined;
}

export interface DraftDeps extends ReadOnlyAgent, ProofOffer {
  /** The criteria-drafting skill folder: terafactory's, or the project's own (ADR-073). */
  readonly skill: string;
  /** Who merges a change here (`factory.auto_merge`): a person, who then approves it, or the factory, once certified. */
  readonly mergedBy?: MergedBy;
  /** Told what each drafting session cost, answered or not, for the plan's budget. */
  readonly onCost?: (usd: number) => void;
}

export type MergedBy = "person" | "factory";

/** How a change is approved, for the drafter to name who takes a process step it sets aside. */
const APPROVALS: Readonly<Record<MergedBy, string>> = {
  person: "a person reviews and merges each pull request, so an approval or review the ticket asks for is theirs to give when they merge.",
  factory: "the factory merges certified work with no person in the loop, so an approval the ticket asks for is the policy's certification; a person who must approve first is a policy change, not a criterion.",
};

// A ticket's criteria from the floor, as Add work allows.
const MAX_DRAFTED = MAX_CRITERIA;
// A draft that drops one of the ticket's own criteria, or names a test or an unknown check, is asked for once more, naming what is wrong, before a person is asked.
const DRAFT_ATTEMPTS = 2;

// `AC-1 covers: 1, 3` — which of the ticket's own criteria a drafted one carries; `1-3`, `1 and 3`, no colon read alike (ADR-097).
const COVERS_LINE = /^\s*([A-Za-z0-9][\w.-]*)\s+covers:?\s*([\d,;\s\u2013-]+(?:(?:and|to)[\d,;\s\u2013-]+)*?)\.?\s*$/i;
// One stated criterion or a range of them in a covers list.
const COVERED = /(\d+)(?:\s*(?:-|\u2013|to)\s*(\d+))?/gi;
// A range wider than any ticket states is a misreading, not a list.
const MAX_RANGE = 100;
// `4 not a criterion: <why>` — a line read as one of the ticket's own criteria that is not one.
const NOT_CRITERION_LINE = /^\s*(?:line\s+)?(\d+)[.):]?\s+not\s+a\s+criterion:\s*(.+?)\s*$/i;
// `AC-2 unprovable: <why>` — a criterion no proof method can prove (ADR-070 D4).
const UNPROVABLE_LINE = /^\s*([A-Za-z0-9][\w.-]*)\s+unprovable:\s*(.+?)\s*$/i;

// How a criterion may be proven when an independent inspector writes the proof (ADR-070).
const INSPECTED_METHODS = `Each criterion is proven in exactly one of three ways. You choose the way;
you never name a test, because none exists yet:

- \`holdout.acceptance\` — behaviour a user or a caller can observe. An
  independent inspector writes a test for it from this criterion alone.
- \`holdout.rule\` — something that must, or must not, appear in the code: a
  removed call, a retired setting, a banned import. The inspector writes a
  rule that is checked against every file of the change.
- one of the project's checks above, by its id — only when that check
  already proves this exact criterion (a lint rule that bans the import, a
  scan that finds the secret), not because the criterion is "tested".`;
// How a criterion may be proven when the project has no inspector: by the test the builder writes and names.
const BUILDER_METHODS = `Each criterion is proven in one of two ways, by one of the project's checks
above:

- \`<check id>::<test name>\` — the automated test that will prove it, in the
  check that runs it (the unit tests unless another fits better). Name the
  test as it will be called in the test report: its own title, with its
  enclosing describe titles joined by \` > \` when the project's runner
  reports them that way. Read the existing tests to see how they are named.
- \`<check id>\` alone — only when that check already proves this exact
  criterion (a lint rule that bans the import, a scan that finds the secret).`;

/** The criteria-drafting skill with the ticket, its own criteria, the project's checks and the proof methods it offers filled in. */
export function renderCriteriaPrompt(skill: StationSkill, ticket: DraftTicket, checks: readonly string[], inspected: boolean, mergedBy: MergedBy = "person"): string {
  const stated = statedCriteria(ticket.description);
  const fill: Readonly<Record<string, string>> = {
    methods: inspected ? INSPECTED_METHODS : BUILDER_METHODS,
    example_check: inspected ? HOLDOUT_TEST_GATE : `${checks[0] ?? "<check id>"}::<test name>`,
    key: ticket.key, title: ticket.title,
    ticket: `${ticket.title}\n\n${ticket.description ?? "(no description)"}`.trim(),
    checks: checks.length > 0 ? checks.map((c) => `- ${c}`).join("\n") : "(none: the project requires no check yet)",
    stated: stated.length > 0 ? stated.map((s, i) => `${i + 1}. ${s}`).join("\n") : "(the ticket states none of its own)",
    approvals: APPROVALS[mergedBy],
  };
  return renderStationSkill(skill, fill);
}

// Markdown an agent wraps its lines in: bold or italic marks and code ticks.
const EMPHASIS = /\*\*|__|`/g;
// A check clause the agent put on a line of its own, under the criterion it ends.
const CHECK_CONTINUATION = /\n[ \t]*(?=\(check:)/gi;

/** The answer as the loop's line format reads it: markdown emphasis removed, a check clause rejoined to its criterion. */
function plainAnswer(answer: string): string {
  return answer.replace(EMPHASIS, "").replace(/[ \t]+$/gm, "").replace(CHECK_CONTINUATION, " ");
}

/** The criteria in the agent's answer, read by the loop's own parser; lines in any other form are not criteria. */
export function criteriaFromAnswer(answer: string): WorkCriterion[] {
  return (criteriaFromDescription(plainAnswer(answer)) ?? []).slice(0, MAX_DRAFTED).map((c) => ({ given: c.given, when: c.when, then: c.then, check: c.check, ...(c.check_ref && !isHoldoutGate(c.check) ? { test: c.check_ref } : {}) }));
}

/** The criteria the answer says no proof method can prove, with why. */
export function unprovableCriteria(answer: string): { readonly id: string; readonly why: string }[] {
  return plainAnswer(answer).split("\n").flatMap((line) => {
    const m = UNPROVABLE_LINE.exec(line);
    return m ? [{ id: m[1]!, why: m[2]!.replace(/\.+$/, "") }] : [];
  });
}

/**
 * What is wrong with each drafted criterion's proof (ADR-070 D3): a check the
 * project does not run, or, with an inspector, a test named before the code
 * exists; without one, a holdout method nobody would run. Empty when every
 * criterion names a method the project offers.
 */
export function misnamedProof(answer: string, offer: ProofOffer): string[] {
  return (criteriaFromDescription(plainAnswer(answer)) ?? []).slice(0, MAX_DRAFTED).flatMap((c) => {
    const problem = proofProblem(c.ac_id, c.check, isHoldoutGate(c.check) && c.check_ref === c.ac_id ? undefined : c.check_ref, offer);
    return problem ? [problem] : [];
  });
}

/** The lines of the ticket's own criteria (1-based) the answer says are not criteria, with why. */
export function setAsideLines(answer: string, stated: readonly string[]): SetAsideLine[] {
  const seen = new Map<number, SetAsideLine>();
  for (const line of plainAnswer(answer).split("\n")) {
    const m = NOT_CRITERION_LINE.exec(line);
    const n = m ? Number(m[1]) : 0;
    if (m && n >= 1 && n <= stated.length && !seen.has(n)) seen.set(n, { line: n, text: stated[n - 1]!, why: m[2]!.replace(/\.+$/, "") });
  }
  return [...seen.values()].sort((a, b) => a.line - b.line);
}

/** Which of the ticket's own criteria each id in `answer` says it carries: `covers: 1, 3`, `1-3`, `1 and 3`. */
export function coversOf(answer: string): Map<string, Set<number>> {
  const covers = new Map<string, Set<number>>();
  for (const line of plainAnswer(answer).split("\n")) {
    const m = COVERS_LINE.exec(line);
    if (!m) continue;
    const id = m[1]!.toLowerCase();
    const set = covers.get(id) ?? new Set<number>();
    for (const r of m[2]!.matchAll(COVERED)) {
      const from = Number(r[1]);
      const to = r[2] !== undefined ? Number(r[2]) : from;
      if (to >= from && to - from <= MAX_RANGE) for (let n = from; n <= to; n++) set.add(n);
    }
    covers.set(id, set);
  }
  return covers;
}

/** The numbers (1-based) of the ticket's own criteria that no drafted criterion in `answer` says it carries, nor the answer sets aside as not a criterion. */
export function uncoveredCriteria(answer: string, statedCount: number, setAside: readonly number[] = []): number[] {
  const drafted = new Set((criteriaFromDescription(plainAnswer(answer)) ?? []).slice(0, MAX_DRAFTED).map((c) => c.ac_id.toLowerCase()));
  const covered = new Set([...coversOf(answer)].filter(([id]) => drafted.has(id)).flatMap(([, ns]) => [...ns]));
  return Array.from({ length: statedCount }, (_, i) => i + 1).filter((n) => !covered.has(n) && !setAside.includes(n));
}

/**
 * Drafts criteria for `ticket` with the project's agent, read-only on a
 * throwaway worktree of `base` (agent-draft.ts), its prompt and answer kept.
 * A line read as one of the ticket's own criteria may be set aside as not
 * one, with why: it never halts the draft and goes with it.
 * A draft that leaves out a criterion the ticket states, or names a test or
 * a check that is not a proof method, is asked for again, naming what is
 * wrong; one that still is is refused with the draft attached. A draft that
 * says a criterion cannot be proven is refused at once with why: the ticket
 * stays at Planned for a person (ADR-070 D4).
 */
export async function draftCriteria(consumerRoot: string, ticket: DraftTicket, deps: DraftDeps): Promise<CriteriaDraft> {
  let skill: StationSkill;
  try {
    skill = loadStationSkill(deps.skill);
  } catch (err) {
    if (err instanceof StationSkillError) return { ok: false, detail: err.message };
    throw err;
  }
  const stated = statedCriteria(ticket.description);
  const prompt = renderCriteriaPrompt(skill, ticket, deps.checks, deps.inspected, deps.mergedBy);
  let wrong = "";
  let criteria: WorkCriterion[] = [];
  let setAside: SetAsideLine[] = [];
  for (let attempt = 1; attempt <= DRAFT_ATTEMPTS; attempt++) {
    const asked = await askReadOnly(consumerRoot, ticket.key, "draft criteria", wrong === "" ? prompt : `${prompt}\n\n${wrong} Answer again with every criterion in the form above.\n`, deps, deps.onCost);
    if (!asked.ok) return asked;
    if (asked.answer.trim() === "") return { ok: false, detail: `${deps.agent} ended its session without an answer; its transcript is kept under .terafactory/runtime/drafts` };
    criteria = criteriaFromAnswer(asked.answer);
    const unprovable = unprovableCriteria(asked.answer);
    // A criterion nothing can prove is set aside with why, on the lines it carries, and the provable ones go on (ADR-097).
    const covers = coversOf(asked.answer);
    const cannot = unprovable.flatMap((u) => [...(covers.get(u.id.toLowerCase()) ?? [])].filter((n) => n >= 1 && n <= stated.length).map((n) => ({ line: n, text: stated[n - 1]!, why: `no way to prove it: ${u.why}` })));
    setAside = [...setAsideLines(asked.answer, stated), ...cannot].filter((s, i, all) => all.findIndex((o) => o.line === s.line) === i).sort((a, b) => a.line - b.line);
    if (unprovable.length > 0 && criteria.length === 0) {
      return { ok: false, detail: `${deps.agent} found no way to prove ${unprovable.map((u) => `${u.id}: ${u.why}`).join("; ")}. Make it provable or change the ticket, then approve.${setAsideWords(setAside)}`, criteria, drafted_by: deps.agent };
    }
    // An answer in another form is asked for once more, naming the form, before anyone is told (ADR-095).
    if (criteria.length === 0) {
      if (attempt < DRAFT_ATTEMPTS) {
        wrong = "Your answer had no criterion the factory could read. Write each one on a line of its own, exactly as: AC-1: given <context>, when <action>, then <outcome> (check: <how it is proven>).";
        continue;
      }
      return { ok: false, detail: `${deps.agent} answered without a criterion in the expected form; write them by hand` };
    }
    const missing = uncoveredCriteria(asked.answer, stated.length, setAside.map((s) => s.line));
    const misnamed = misnamedProof(asked.answer, deps);
    if (missing.length === 0 && misnamed.length === 0) return { ok: true, criteria, drafted_by: deps.agent, set_aside: setAside, ...(unprovable.length > 0 ? { unprovable } : {}) };
    wrong = [missing.length > 0 ? leftOut(stated, missing) : "", misnamed.length > 0 ? `${misnamed.join("; ")}.` : ""].filter(Boolean).join(" ");
  }
  return { ok: false, detail: `${wrong} Correct them and approve.${setAsideWords(setAside)}`, criteria, drafted_by: deps.agent };
}

/** The lines set aside as not criteria, as a person reads them beside the draft. */
export function setAsideWords(setAside: readonly SetAsideLine[]): string {
  return setAside.length === 0 ? "" : ` Not taken as criteria: ${setAside.map((s) => `"${s.text}" (${s.why})`).join("; ")}.`;
}

function leftOut(stated: readonly string[], missing: readonly number[]): string {
  return `The draft left out ${missing.length === 1 ? "this line" : "these lines"} the ticket states: ${missing.map((n) => `${n}. ${stated[n - 1]}`).join("; ")}. Carry each in a criterion, or, if it is not a criterion, answer "<number> not a criterion: <why>".`;
}
