// Notifications to the right person (design.md §16.4): each person
// chooses, on their own profile, how they are told (a Slack direct message or
// an email) and which of the events their roles are told about; terafactory
// tells them when something concerns them. A Product Owner or Stakeholder
// hears when their ticket is done or needs them; a Reviewer when a pull
// request waits for review; QA when a ticket is ready to verify; an
// Engineering Lead or Delivery Lead when the line or a unit stops; an
// Executive by a weekly summary; an Admin when a connection or credential
// fails, or the Team Server cannot restart a line or back itself up. Every
// message links to the floor page that acts on it, is redacted, never asks
// anyone to approve, and a failure to deliver is recorded and never blocks
// the line.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import { atomicWriteFileSync } from "../runtime/atomic-write.ts";
import { runtimeDir } from "../runtime/runtime-state.ts";
import { assertNoApprovalRequest } from "../services/writeback.ts";
import type { Role } from "../floor/roles.ts";

/** What a person can be told about. */
export const NOTIFY_EVENTS = ["ticket_done", "ticket_needs_you", "review_waiting", "ready_to_verify", "line_stopped", "weekly_summary", "connection_failed", "server_failing"] as const;
export type NotifyEvent = (typeof NOTIFY_EVENTS)[number];

/** Which roles each event is for: a person is told only about events one of their roles is for. */
export const EVENT_ROLES: Readonly<Record<NotifyEvent, readonly Role[]>> = {
  ticket_done: ["product_owner", "stakeholder"],
  ticket_needs_you: ["product_owner", "stakeholder", "engineer"],
  review_waiting: ["reviewer"],
  ready_to_verify: ["qa"],
  line_stopped: ["engineering_lead", "delivery_lead"],
  weekly_summary: ["executive"],
  connection_failed: ["admin"],
  server_failing: ["admin"],
};

/** Events about one ticket go to the people it concerns: its requester and assignees, and to Product Owners for any ticket. */
const ABOUT_A_TICKET: ReadonlySet<NotifyEvent> = new Set(["ticket_done", "ticket_needs_you"]);
const EVERY_TICKET: readonly Role[] = ["product_owner"];

export type NotifyVia = "slack" | "email" | "none";

export interface NotifyPreference {
  readonly via: NotifyVia;
  /** A Slack member id (U…) or an email address: where this person is told. */
  readonly address: string;
  readonly events: readonly NotifyEvent[];
  /** The person's roles and the names trackers know them by, as of their last save (a GitHub team's members are known only at sign-in). */
  readonly roles: readonly Role[];
  readonly aliases: readonly string[];
}

interface PrefsFile {
  readonly schema_version: 1;
  readonly people: Readonly<Record<string, NotifyPreference>>;
}

export class NotifyPreferenceError extends Error {
  readonly failure_mode = "notify.invalid";
  constructor(message: string) {
    super(message);
    this.name = "NotifyPreferenceError";
  }
}

/** Where preferences are kept: on a Team Server once for every project, else in the project's runtime directory. */
export function prefsPath(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return env["TERA_SERVER_DATA"] ? join(env["TERA_SERVER_DATA"], "notify-prefs.json") : join(runtimeDir(consumerRoot), "notify-prefs.json");
}

export function readPrefs(consumerRoot: string, env: NodeJS.ProcessEnv = process.env): Readonly<Record<string, NotifyPreference>> {
  const path = prefsPath(consumerRoot, env);
  if (!existsSync(path)) return {};
  try {
    return (JSON.parse(readFileSync(path, "utf8")) as PrefsFile).people ?? {};
  } catch (err) {
    // A file torn mid-write holds no preference: nobody is told until it is saved again, and the line goes on.
    process.stderr.write(`${JSON.stringify({ event: "notify.prefs_unreadable", detail: redactText((err as Error).message) })}\n`);
    return {};
  }
}

/** The events a person's roles are told about by default. */
export function defaultEvents(roles: readonly Role[]): NotifyEvent[] {
  return NOTIFY_EVENTS.filter((e) => EVENT_ROLES[e].some((r) => roles.includes(r)));
}

// A Slack member id, or one email address.
const SLACK_ID = /^[UW][A-Z0-9]{2,20}$/;
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Saves one person's own preference; refused for an address that is not one of their channel's, or an event none of their roles is for. */
export function savePreference(consumerRoot: string, who: { readonly id: string; readonly roles: readonly Role[]; readonly aliases?: readonly string[] }, input: { readonly via: unknown; readonly address?: unknown; readonly events?: unknown }, env: NodeJS.ProcessEnv = process.env): NotifyPreference {
  const via = input.via;
  if (via !== "slack" && via !== "email" && via !== "none") throw new NotifyPreferenceError("via is slack, email or none");
  const address = typeof input.address === "string" ? input.address.trim() : "";
  if (via === "slack" && !SLACK_ID.test(address)) throw new NotifyPreferenceError("a Slack address is your member id (Profile → Copy member ID), like U012ABCDEF");
  if (via === "email" && !EMAIL.test(address)) throw new NotifyPreferenceError(`${address || "that"} is not an email address`);
  const allowed = defaultEvents(who.roles);
  const events = Array.isArray(input.events) ? [...new Set(input.events.map(String))] : allowed;
  const bad = events.find((e) => !allowed.includes(e as NotifyEvent));
  if (bad) throw new NotifyPreferenceError(`${bad} is not something your roles are told about (${allowed.join(", ") || "none"})`);
  const pref: NotifyPreference = { via, address: via === "none" ? "" : address, events: events as NotifyEvent[], roles: [...who.roles], aliases: [...(who.aliases ?? [])] };
  const people = { ...readPrefs(consumerRoot, env), [who.id]: pref };
  mkdirSync(dirname(prefsPath(consumerRoot, env)), { recursive: true });
  atomicWriteFileSync(prefsPath(consumerRoot, env), `${JSON.stringify({ schema_version: 1, people }, null, 2)}\n`);
  return pref;
}

/** What one person is told about a ticket or the line. */
export interface PersonalNotice {
  readonly event: NotifyEvent;
  /** The ticket it is about; absent for the line, a summary or a connection. */
  readonly unitId?: string;
  /** Who asked for the ticket and who it is assigned to, as the tracker names them. */
  readonly requester?: string | null;
  readonly assignees?: readonly string[];
  readonly subject: string;
  readonly lines: readonly string[];
  /** The floor page that acts on it, from floor.public_url. */
  readonly link?: string;
}

/** The people a notice goes to: their preference names its event, one of their roles is for it, and, about a ticket, it concerns them. */
export function recipientsOf(notice: PersonalNotice, prefs: Readonly<Record<string, NotifyPreference>>): string[] {
  const related = (id: string, p: NotifyPreference): boolean => {
    const names = [id, ...p.aliases].map((n) => n.toLowerCase());
    return [notice.requester ?? "", ...(notice.assignees ?? [])].some((n) => n !== "" && names.includes(n.toLowerCase()));
  };
  return Object.entries(prefs)
    .filter(([, p]) => p.via !== "none" && p.events.includes(notice.event) && EVENT_ROLES[notice.event].some((r) => p.roles.includes(r)))
    .filter(([id, p]) => !ABOUT_A_TICKET.has(notice.event) || related(id, p) || EVERY_TICKET.some((r) => p.roles.includes(r)))
    .map(([id]) => id)
    .sort();
}

export interface DeliveryResult {
  readonly to: string;
  readonly ok: boolean;
  readonly reason?: string;
}

// One message is one HTTP or SMTP call; the adapter's own bound plus process start-up.
const NOTIFY_TIMEOUT_MS = 30_000;

/**
 * Tells each person the notice concerns, by their own channel. Never throws:
 * a message that cannot be delivered is returned as failed, for the caller
 * to record, and never changes the outcome it reports.
 */
export async function notifyPeople(consumerRoot: string, notice: PersonalNotice, opts: { readonly env?: NodeJS.ProcessEnv; readonly terafactoryRoot?: string } = {}): Promise<readonly DeliveryResult[]> {
  const prefs = readPrefs(consumerRoot, opts.env);
  const to = recipientsOf(notice, prefs);
  if (to.length === 0) return [];
  let subject: string;
  let body: string;
  try {
    subject = redactText(notice.subject);
    body = redactText([...notice.lines, ...(notice.link ? [`Open: ${notice.link}`] : [])].join("\n"));
    assertNoApprovalRequest(`${subject}\n${body}`);
  } catch (err) {
    return to.map((id) => ({ to: id, ok: false, reason: `render_failed: ${redactText((err as Error).message)}` }));
  }
  const results: DeliveryResult[] = [];
  for (const id of to) {
    const p = prefs[id]!;
    try {
      const call = await callAdapter({
        category: "notify", impl: p.via, fn: "tera_notify_send", args: [p.address, subject, body], repoRoot: consumerRoot, timeoutMs: NOTIFY_TIMEOUT_MS,
        ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}), ...(opts.env ? { env: opts.env } : {}),
      });
      const parsed = call.parsed as { ok?: boolean; reason?: string } | undefined;
      results.push(parsed?.ok === true ? { to: id, ok: true } : { to: id, ok: false, reason: parsed?.reason ?? "adapter_error" });
    } catch (err) {
      results.push({ to: id, ok: false, reason: err instanceof AdapterError ? "adapter_error" : redactText((err as Error).message) });
    }
  }
  return results;
}

// A week between Executive summaries.
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const lastSummaryPath = (consumerRoot: string): string => join(runtimeDir(consumerRoot), "weekly-summary.json");

/**
 * The week's numbers for the people who chose the weekly summary, at most
 * once a week per project: what was certified, what it cost per certified
 * change, what stopped and what escaped. Numbers only: no unit, transcript
 * or person. Returns the deliveries, empty when it is not due.
 */
export async function weeklySummary(consumerRoot: string, project: string, count: () => { readonly certified: number; readonly costPerCertified: number | null; readonly stopped: number; readonly escapes: number }, now: Date, opts: { readonly env?: NodeJS.ProcessEnv; readonly terafactoryRoot?: string; readonly floorUrl?: string } = {}): Promise<readonly DeliveryResult[]> {
  // Nobody chose it: nothing is counted, nothing is written.
  if (!Object.values(readPrefs(consumerRoot, opts.env)).some((p) => p.events.includes("weekly_summary"))) return [];
  const path = lastSummaryPath(consumerRoot);
  const last = existsSync(path) ? Date.parse((JSON.parse(readFileSync(path, "utf8")) as { at?: string }).at ?? "") : NaN;
  if (Number.isFinite(last) && now.getTime() - last < WEEK_MS) return [];
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify({ schema_version: 1, at: now.toISOString() })}\n`);
  const numbers = count();
  const cost = numbers.costPerCertified === null ? "no certified change yet" : `$${numbers.costPerCertified.toFixed(2)} per certified change`;
  return notifyPeople(consumerRoot, {
    event: "weekly_summary", subject: `${project}: the week on the line`,
    lines: [`${numbers.certified} certified this week, ${cost}.`, `${numbers.stopped} stopped now; ${numbers.escapes} escapes rolled back this week.`],
    ...(opts.floorUrl ? { link: opts.floorUrl } : {}),
  }, opts);
}
