// which agent failures are the account refusing work, not the task failing.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { accountExhausted, codexFailureKind, messageFailureKind } from "../../cli/src/harness/agent-failure.ts";

describe("agent account failures", () => {
  it("maps Codex's typed codexErrorInfo, as a string or an object variant", () => {
    assert.equal(codexFailureKind("usageLimitExceeded"), "usage_limit");
    assert.equal(codexFailureKind({ unauthorized: {} }), "unauthorized");
    assert.equal(codexFailureKind("contextWindowExceeded"), undefined);
    assert.equal(codexFailureKind(undefined), undefined);
  });

  it("reads an agent's own words for a limit or a sign-in problem, and nothing else", () => {
    for (const m of ["You've hit your usage limit.", "Claude AI usage limit reached|1759000000", "Rate limit exceeded", "Your credit balance is too low", "Authentication required: 403 Your current subscription does not have access to Kimi Code right now. Upgrade your plan to keep coding with Kimi Code", "Internal error: usage credits auto reload monthly max reached, increase your monthly max or add usage credits at https://ollama.com/settings", "stream error: You exceeded your current quota, please check your plan and billing details.", "{\"error\":{\"code\":\"insufficient_quota\"}}", "Internal error: API Error: 400 You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC.", "You have hit your spend limit"]) assert.equal(messageFailureKind(m), "usage_limit", m);
    for (const m of ["Authentication required", "Invalid API key", "Not logged in · Please run /login"]) assert.equal(messageFailureKind(m), "unauthorized", m);
    for (const m of ["tests failed", "seeded failure", "Internal error", "the limit of the loop was reached"]) assert.equal(messageFailureKind(m), undefined, m);
  });

  it("tells a spent account, which a person must top up, from a window that resets on a clock", () => {
    for (const m of ["Quota exceeded. Check your plan and billing details.", "stream error: You exceeded your current quota, please check your plan and billing details.", "{\"error\":{\"code\":\"insufficient_quota\"}}", "Your credit balance is too low", "usage credits auto reload monthly max reached, increase your monthly max or add usage credits"]) assert.equal(accountExhausted(m), true, m);
    for (const m of ["You've hit your usage limit. Upgrade to Pro or try again at 2:32 PM.", "Rate limit exceeded", "Claude AI usage limit reached|1759000000"]) assert.equal(accountExhausted(m), false, m);
  });
});
