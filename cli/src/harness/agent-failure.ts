// Why an agent refused to work at all, as opposed to failing at the task
//: its account hit a usage limit or is not signed in. Retrying
// cannot help, so the loop halts once with agent_limit instead of spending
// every attempt. Codex reports this typed (turn.error.codexErrorInfo); ACP
// agents only as error text, so that text is matched narrowly here.

import { redactText } from "./redaction.ts";

export type AgentFailureKind = "usage_limit" | "unauthorized";

// Codex app-server CodexErrorInfo values that mean the account, not the task, failed.
const CODEX_ERROR_KINDS: Readonly<Record<string, AgentFailureKind>> = {
  usageLimitExceeded: "usage_limit",
  unauthorized: "unauthorized",
};

// ACP defines auth_required as -32000; agents use it when they are not signed in.
export const ACP_AUTH_REQUIRED = -32000;

// A plan that does not include the agent is a limit of the account too, even when the agent says it as an auth error (Kimi Code's 403, 2026-09-30).
// Ollama Cloud's cap reads "usage credits auto reload monthly max reached" (testbed AW-106 2026-10-03).
// OpenAI's own words for an exhausted key: "You exceeded your current quota", "insufficient_quota" (the QA org key, 2026-10-15).
// Anthropic's API words a key's own spend cap "You have reached your specified API usage limits" (a QA project, 2026-10-29: ).
const USAGE_LIMIT = /\b(usage limits?|rate limits?|spend(ing)? limits?|quota (exceeded|reached)|exceeded your current quota|insufficient_quota|out of credits|credit balance is too low|subscription does not (have|include)|upgrade your plan|monthly max reached|add usage credits)\b/i;
// An account whose money or quota is spent, as opposed to a window that resets on a clock: a person must add credit (QA's Codex key, 2026-10-15).
const ACCOUNT_EXHAUSTED = /\b(exceeded your current quota|insufficient_quota|check your plan and billing|billing details|credit balance is too low|out of credits|add usage credits|monthly max reached)\b/i;
const UNAUTHORIZED = /\b(unauthori[sz]ed|not logged in|authentication (required|failed)|invalid api key|please (log|sign) in)\b/i;

/** The kind named by a Codex turn error's `codexErrorInfo` (a string, or an object keyed by the variant). */
export function codexFailureKind(info: unknown): AgentFailureKind | undefined {
  const variant = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : undefined;
  return variant ? CODEX_ERROR_KINDS[variant] : undefined;
}

/** Whether a usage limit's text says the account itself is spent, so it ends only when a person adds credit, not on a clock. */
export function accountExhausted(message: string): boolean {
  return ACCOUNT_EXHAUSTED.test(message);
}

/** The kind an agent's own error text states, if it states one of these two plainly. */
export function messageFailureKind(message: string): AgentFailureKind | undefined {
  if (USAGE_LIMIT.test(message)) return "usage_limit";
  if (UNAUTHORIZED.test(message)) return "unauthorized";
  return undefined;
}

// The provider's own words kept with a refused credential: enough to say which and why, never a key.
const SIGNIN_WORDS_MAX = 300;

/** What a unit halted agent_signin says: whose credential was refused, the provider's words, and what a person does. */
export function signinDetail(agent: string | undefined, message: string | undefined): string {
  const said = message?.trim() ? `: ${redactText(message.trim()).slice(0, SIGNIN_WORDS_MAX)}` : "";
  return `${agent ?? "the agent"}'s credential was refused${said}. Reconnect it in the organization's agent keys, then resume`;
}
