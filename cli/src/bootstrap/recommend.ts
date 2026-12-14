// What happens to a finding (BOOT.4, docs/bootstrap-loop.md §9): the person
// applies it, raises it as a story, or dismisses it; or, when the project's
// policy says `auto_raise`, findings at or above a severity are raised for
// them up to a cap. Raising a story creates a ticket through the tracker the
// project already uses (an adapter, or a card in kanban.md's Backlog); it
// never moves it into the factory's active state, so nothing is built until
// the project's own intake takes it. Raised once: a fingerprint that already
// has a ticket, or was dismissed, is never raised again.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { callAdapter } from "../adapters/loader.ts";
import type { BootstrapConfig } from "../config/config-loader.ts";
import { redactText } from "../harness/redaction.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { insertUnderHeading } from "../services/backlog.ts";
import { SEVERITY_ORDER, type Finding, type FindingStatus } from "./findings.ts";

export const BOOTSTRAP_LABEL = "terafactory-bootstrap";
const KANBAN_BACKLOG_HEADING = "Backlog";
const RAISE_TIMEOUT_MS = 60_000;

export type TrackerTarget =
  | {
    readonly kind: "adapter"; readonly impl: string; readonly projectKey: string; readonly issueType: string; readonly terafactoryRoot: string; readonly env?: NodeJS.ProcessEnv;
    /** The statuses whose tickets the floor offers for intake (WORKFLOW.md tracker.backlog_states): a story raised here is put in the first, so it is in the Backlog it is meant for. */
    readonly backlogStates?: readonly string[];
  }
  | { readonly kind: "kanban"; readonly path: string; readonly keyPrefix: string }
  | { readonly kind: "none" };

/** A story's title and body for a finding: what it is, the evidence, the proposed fix, and a criterion that is true when it is fixed. */
export function storyOf(f: Finding): { readonly title: string; readonly description: string } {
  const title = redactText(f.title).replace(/[[\]]/g, " ").replace(/\s+/g, " ").trim();
  const lines = [
    `Raised by terafactory bootstrap, finding ${f.id} (${f.kind}, ${f.severity}).`,
    `Labels: ${BOOTSTRAP_LABEL}`,
    "",
    redactText(f.detail),
    ...(f.workspace ? ["", `Where: ${f.workspace}`] : []),
    ...(f.evidence.length > 0 ? ["", "Evidence:", ...f.evidence.map((e) => `- ${redactText(e)}`)] : []),
    "",
    `Proposed fix (${f.fix.type}): ${redactText(f.fix.detail)}`,
    "",
    // A criterion a ticket can prove where the finding says how (a workspace's command); else the proof is run again (ADR-097).
    f.acceptance ? `Acceptance criteria\n- ${redactText(f.acceptance)}.` : `Acceptance: given the default branch, when terafactory bootstrap is run, then finding ${f.id} is no longer reported.`,
  ];
  return { title: `[bootstrap] ${title}`, description: lines.join("\n") };
}

export type RaiseResult =
  | { readonly ok: true; readonly ticket: string; /** Said when the story was created but could not be put in the backlog: it then has to be moved by hand. */ readonly note?: string }
  | { readonly ok: false; readonly reason: string };

/** Creates the ticket for `f` in the project's tracker. Never throws for a tracker's refusal. */
// How much of a tracker's refusal is shown: its code and its own words, not a whole response.
const RAISE_REASON_CHARS = 400;

export async function raiseStory(root: string, f: Finding, target: TrackerTarget): Promise<RaiseResult> {
  return raiseTicket(root, storyOf(f), target);
}

/** Creates `story` in the project's tracker's backlog (a kanban file's, or the adapter's). Never throws for a tracker's refusal. */
export async function raiseTicket(root: string, story: { readonly title: string; readonly description: string; /** The logical issue type (epic, story) where the tracker has types; the target's own otherwise. */ readonly type?: string; /** The epic it belongs to, where the tracker keeps parents. */ readonly parent?: string }, target: TrackerTarget): Promise<RaiseResult> {
  if (target.kind === "none") return { ok: false, reason: "no tracker is configured to raise it in; the finding can be exported instead" };
  if (target.kind === "kanban") {
    const path = join(root, target.path);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const used = [...text.matchAll(new RegExp(`\\[${target.keyPrefix}-(\\d+)\\]`, "g"))].map((m) => Number(m[1]));
    const key = `${target.keyPrefix}-${Math.max(0, ...used) + 1}`;
    const body = story.description.split("\n").map((l) => l.trim()).filter((l) => l !== "").map((l) => `  ${l}`);
    const lines = text.split("\n");
    insertUnderHeading(lines, KANBAN_BACKLOG_HEADING, [`- [${key}] ${story.title}${story.title.startsWith("[bootstrap]") ? " #bootstrap" : ""}`, ...body]);
    atomicWriteFileSync(path, lines.join("\n"));
    return { ok: true, ticket: key };
  }
  try {
    const r = await callAdapter({
      category: "tracker", impl: target.impl, fn: "tera_tracker_create_issue",
      args: [target.projectKey, story.type ?? target.issueType, story.title, story.description, ...(story.parent ? [story.parent] : [])],
      repoRoot: root, terafactoryRoot: target.terafactoryRoot, timeoutMs: RAISE_TIMEOUT_MS,
      ...(target.env ? { env: target.env } : {}),
    });
    const parsed = r.parsed as { ok?: boolean; issue_key?: unknown; reason?: unknown; detail?: unknown } | undefined;
    if (r.ok && parsed?.ok !== false && typeof parsed?.issue_key === "string" && parsed.issue_key !== "") {
      const ticket = parsed.issue_key;
      const note = await intoBacklog(root, ticket, target);
      return { ok: true, ticket, ...(note ? { note } : {}) };
    }
    // The tracker's own words say why (a permission, the repository, a field): a code alone tells the person nothing.
    const code = String(parsed?.reason ?? r.reason ?? (r.stderr.trim().split("\n").at(-1) || "the tracker did not create the issue"));
    const detail = typeof parsed?.detail === "string" ? redactText(parsed.detail.trim().split("\n").filter(Boolean).join(" ")) : "";
    return { ok: false, reason: (detail ? `${code}: ${detail}` : code).slice(0, RAISE_REASON_CHARS) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message.slice(0, 300) : "the tracker could not be reached" };
  }
}

/**
 * A new ticket lands in its project's first status, which is not always one the floor reads as its backlog (a board
 * whose new issues start in "Backlog" where the floor's backlog is "To Do"): so it is moved to the first backlog state,
 * where "never moves it into the factory's active state" still holds. A tracker that cannot move it leaves the story
 * created, and the person is told where it is and what to do, never that it failed.
 */
async function intoBacklog(root: string, ticket: string, target: Extract<TrackerTarget, { kind: "adapter" }>): Promise<string | null> {
  const state = target.backlogStates?.[0];
  if (!state) return null;
  try {
    const r = await callAdapter({
      category: "tracker", impl: target.impl, fn: "tera_tracker_transition", args: [ticket, state],
      repoRoot: root, terafactoryRoot: target.terafactoryRoot, timeoutMs: RAISE_TIMEOUT_MS,
      ...(target.env ? { env: target.env } : {}),
    });
    const parsed = r.parsed as { ok?: boolean; reason?: string } | undefined;
    if (r.ok && parsed?.ok !== false) return null;
    return `${ticket} was created, but could not be moved to ${state} (${String(parsed?.reason ?? "the tracker refused").slice(0, 100)}): move it there by hand so it shows in the backlog.`;
  } catch (err) {
    return `${ticket} was created, but could not be moved to ${state} (${err instanceof Error ? err.message.slice(0, 100) : "the tracker could not be reached"}): move it there by hand so it shows in the backlog.`;
  }
}

/**
 * The finding's current evidence as a comment on the story already raised
 * from it: a story raised before the evidence existed, or one a
 * later proof gave more to, keeps its first body, and the agent that takes it
 * reads the ticket. Never throws for a tracker's refusal.
 */
export async function commentEvidence(root: string, f: Finding, target: TrackerTarget): Promise<RaiseResult> {
  if (f.ticket === undefined) return { ok: false, reason: `${f.id} has no story to add it to` };
  if (target.kind !== "adapter") return { ok: false, reason: "the evidence can be added only to a story in a tracker the adapters reach" };
  const body = ["From the latest environment proof of this repository:", "", f.detail, ...(f.evidence.length > 0 ? ["", "Evidence:", ...f.evidence.map((e) => `- ${redactText(e)}`)] : []), "", `Proposed fix (${f.fix.type}): ${redactText(f.fix.detail)}`].join("\n");
  try {
    const r = await callAdapter({
      category: "tracker", impl: target.impl, fn: "tera_tracker_add_comment", args: [f.ticket, redactText(body)],
      repoRoot: root, terafactoryRoot: target.terafactoryRoot, timeoutMs: RAISE_TIMEOUT_MS,
      ...(target.env ? { env: target.env } : {}),
    });
    const parsed = r.parsed as { ok?: boolean; reason?: unknown } | undefined;
    if (r.ok && parsed?.ok !== false) return { ok: true, ticket: f.ticket, note: `Added the current evidence to ${f.ticket} as a comment.` };
    return { ok: false, reason: String(parsed?.reason ?? r.reason ?? "the tracker did not take the comment").slice(0, 300) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message.slice(0, 300) : "the tracker could not be reached" };
  }
}

/** The findings that `auto_raise` would raise now: open, not applied or dismissed, not yet a ticket, at or above the severity, up to the cap. */
export function dueToRaise(findings: readonly Finding[], policy: BootstrapConfig["recommendations"]): Finding[] {
  if (policy.mode !== "auto_raise") return [];
  const min = SEVERITY_ORDER[policy.auto_raise_min_severity];
  return findings
    // Applying is the fix for a config_change; a person decides what a story is for what only a person can supply.
    .filter((f) => f.status === "open" && f.ticket === undefined && SEVERITY_ORDER[f.severity] >= min && f.fix.type !== "external_input" && !f.fix.auto_applicable)
    .slice(0, policy.max_stories_per_run);
}

export interface RaisedOne {
  readonly id: string;
  readonly ticket?: string;
  readonly reason?: string;
}

/** Raises what `auto_raise` says is due, returning the findings with their tickets and what happened to each. */
export async function autoRaise(root: string, findings: readonly Finding[], policy: BootstrapConfig["recommendations"], target: TrackerTarget): Promise<{ readonly findings: Finding[]; readonly raised: readonly RaisedOne[] }> {
  const due = new Set(dueToRaise(findings, policy).map((f) => f.id));
  const raised: RaisedOne[] = [];
  const next: Finding[] = [];
  for (const f of findings) {
    if (!due.has(f.id)) {
      next.push(f);
      continue;
    }
    const r = await raiseStory(root, f, target);
    if (r.ok) {
      raised.push({ id: f.id, ticket: r.ticket });
      next.push({ ...f, status: "raised" as FindingStatus, ticket: r.ticket });
    } else {
      raised.push({ id: f.id, reason: r.reason });
      next.push(f);
    }
  }
  return { findings: next, raised };
}

export function dismiss(f: Finding, by: string, reason: string, now: Date): Finding {
  return { ...f, status: "dismissed", dismissed: { by, reason: redactText(reason).slice(0, 300), at: now.toISOString() } };
}

/** The findings as Markdown, for a project with no tracker or for a person to paste. */
export function findingsMarkdown(findings: readonly Finding[]): string {
  if (findings.length === 0) return "# Bootstrap findings\n\nNothing to report.\n";
  const lines = ["# Bootstrap findings", ""];
  for (const f of findings) {
    const s = storyOf(f);
    lines.push(`## ${s.title} (${f.status})`, "", s.description, "");
  }
  return lines.join("\n");
}
