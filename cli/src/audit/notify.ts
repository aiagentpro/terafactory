// Terminal, HALT, release and rollback notifications (W12-AUDIT-003,
// FR-AUDIT-03, design.md §16.4). One renderer — factual, redacted, never
// asking anyone to approve anything — and one sender that never throws:
// a notification that cannot be delivered is recorded, and never changes
// the outcome it reports.

import { callAdapter, AdapterError } from "../adapters/loader.ts";
import { redactText } from "../harness/redaction.ts";
import type { RunRegistry } from "../loop/run-registry.ts";
import type { Writer } from "../loop/state-machine.ts";
import { assertNoApprovalRequest } from "../services/writeback.ts";

// One notification is one HTTP call; the adapter's own curl bound (TERA_NOTIFY_TIMEOUT_S, 10s) plus process startup.
const NOTIFY_TIMEOUT_MS = 30_000;
const SHORT_SHA = 12;

export const NOTIFY_WRITER: Writer = { kind: "system", component: "notify" };

export type NotificationKind = "terminal" | "halt" | "release" | "rollback" | "agent_limit";

export type Notification =
  | { readonly kind: "halt"; readonly runId: string; readonly traceId: string; readonly unitId: string; readonly failureMode: string; readonly detail: string; readonly recoveryActions?: readonly string[] }
  | { readonly kind: "terminal"; readonly runId: string; readonly traceId: string; readonly unitId?: string; readonly terminalState: string }
  | { readonly kind: "release"; readonly runId: string; readonly traceId: string; readonly unitId?: string; readonly environment: string; readonly revision: string }
  | { readonly kind: "rollback"; readonly runId: string; readonly traceId: string; readonly unitId?: string; readonly environment: string; readonly toRevision: string; readonly reason: string }
  | { readonly kind: "agent_limit"; readonly runId: string; readonly traceId: string; readonly unitId: string; readonly agent: string; readonly station: string; readonly until: string; readonly handedTo: string | null; readonly exhausted: boolean; readonly reason: string };

function quote(text: string): string {
  return `\`${text.replace(/`/g, "'").replace(/\n/g, " ")}\``;
}

export interface RenderedNotification {
  readonly subject: string;
  readonly body: string;
}

/** Subject line and body for a notification, redacted. Throws ApprovalRequestError if the text would ask for approval (principle G.1: the loop never waits on a person). */
export function renderNotification(n: Notification): RenderedNotification {
  const subject = ((): string => {
    switch (n.kind) {
      case "halt":
        return `HALT · ${n.unitId} · ${n.failureMode}`;
      case "terminal":
        return `${n.unitId ?? `run ${n.runId}`} · ${n.terminalState}`;
      case "release":
        return `RELEASED · ${n.environment} · ${n.revision.slice(0, SHORT_SHA)}`;
      case "rollback":
        return `ROLLED BACK · ${n.environment} → ${n.toRevision.slice(0, SHORT_SHA)}`;
      case "agent_limit":
        return `AGENT LIMIT · ${n.agent} (${n.station}) · ${n.exhausted ? "account out of credit" : "usage limit"}`;
    }
  })();
  const facts: [string, string | undefined][] = [
    ["Run", n.runId],
    ["Unit", n.unitId],
    // The detail is quoted system output, not terafactory speaking: rendered as code so it is never read as a request.
    ...(n.kind === "halt" ? ([["Failure mode", n.failureMode], ["Detail", quote(n.detail)], ["Recovery", n.recoveryActions?.join(", ")]] as [string, string | undefined][]) : []),
    ...(n.kind === "terminal" ? ([["State", n.terminalState]] as [string, string][]) : []),
    ...(n.kind === "release" ? ([["Environment", n.environment], ["Revision", n.revision]] as [string, string][]) : []),
    ...(n.kind === "rollback" ? ([["Environment", n.environment], ["Rolled back to", n.toRevision], ["Reason", quote(n.reason)]] as [string, string][]) : []),
    ...(n.kind === "agent_limit" ? ([["Agent", `${n.agent} at the ${n.station}`], ["Reason", quote(n.reason)], ["Asked again", n.until], ["Work goes to", n.handedTo ?? "no other ready agent: its tickets wait"], ["Fix", n.exhausted ? "add credit to the account, or change its key in Connections" : undefined]] as [string, string | undefined][]) : []),
    ["Trace", n.traceId],
  ];
  const body = facts.filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}: ${v}`).join("\n");
  const rendered = { subject: redactText(subject), body: redactText(body) };
  assertNoApprovalRequest(`${rendered.subject}\n${rendered.body}`);
  return rendered;
}

export type NotifyResult =
  | { readonly kind: "sent"; readonly subject: string }
  | { readonly kind: "failed"; readonly reason: string; readonly detail: string };

export interface SendOptions {
  readonly repoRoot: string;
  /** `project.notify` from agentic.config.yaml. */
  readonly impl: string;
  readonly notification: Notification;
  /** Impl-specific destination; empty uses the impl's default. */
  readonly channel?: string;
  /** Records notify.sent / notify.failed on the unit when given with a unitId. */
  readonly registry?: RunRegistry;
  readonly terafactoryRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** Renders and delivers one notification through the notify adapter. Never throws. */
export async function sendNotification(opts: SendOptions): Promise<NotifyResult> {
  const n = opts.notification;
  let result: NotifyResult;
  try {
    const { subject, body } = renderNotification(n);
    const call = await callAdapter({
      category: "notify",
      impl: opts.impl,
      fn: "tera_notify_send",
      args: [opts.channel ?? "", subject, body],
      repoRoot: opts.repoRoot,
      timeoutMs: NOTIFY_TIMEOUT_MS,
      ...(opts.terafactoryRoot ? { terafactoryRoot: opts.terafactoryRoot } : {}),
      env: { ...(opts.env ?? process.env), TERA_TRACE_ID: n.traceId },
    });
    const parsed = call.parsed as { ok?: boolean; reason?: string } | undefined;
    result = parsed?.ok === true
      ? { kind: "sent", subject }
      : { kind: "failed", reason: parsed?.reason ?? "adapter_error", detail: redactText(call.stderr.slice(0, 500)) };
  } catch (cause) {
    const reason = cause instanceof AdapterError ? "adapter_error" : "render_failed";
    result = { kind: "failed", reason, detail: redactText(cause instanceof Error ? cause.message : String(cause)) };
  }
  if (opts.registry && n.unitId) {
    if (result.kind === "sent") opts.registry.recordUnitEvent(n.unitId, "notify.sent", { notification: n.kind, adapter: `notify/${opts.impl}`, subject: result.subject }, NOTIFY_WRITER);
    else opts.registry.recordUnitEvent(n.unitId, "notify.failed", { notification: n.kind, adapter: `notify/${opts.impl}`, reason: result.reason }, NOTIFY_WRITER);
  }
  return result;
}
