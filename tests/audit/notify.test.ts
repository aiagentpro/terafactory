// W12-AUDIT-003, FR-AUDIT-03, design.md §16.4 — terminal, HALT,
// release and rollback notifications: one redacted renderer, delivery
// through the configured adapter, failures recorded and never thrown.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { renderNotification, sendNotification, type Notification } from "../../cli/src/audit/notify.ts";
import { ApprovalRequestError } from "../../cli/src/services/writeback.ts";
import { RunRegistry, eventsPath } from "../../cli/src/loop/run-registry.ts";
import { readEventLog } from "../../cli/src/loop/event-log.ts";
import { runOnce } from "../../cli/src/loop/orchestrator.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { fixtureRepo, REPO_ROOT } from "../examples/fixture-repo.ts";

const FAKE_BIN = resolve(import.meta.dirname, "..", "adapters", "fixtures", "bin");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const base = { runId: "RUN-1", traceId: "trace-1" };

describe("renderNotification (golden)", () => {
  const cases: [Notification, string, string][] = [
    [{ ...base, kind: "halt", unitId: "DEMO-1", failureMode: "git_error", detail: "push rejected", recoveryActions: ["repair_environment"] },
      "HALT · DEMO-1 · git_error",
      "Run: RUN-1\nUnit: DEMO-1\nFailure mode: git_error\nDetail: `push rejected`\nRecovery: repair_environment\nTrace: trace-1"],
    [{ ...base, kind: "terminal", unitId: "DEMO-1", terminalState: "released" },
      "DEMO-1 · released",
      "Run: RUN-1\nUnit: DEMO-1\nState: released\nTrace: trace-1"],
    [{ ...base, kind: "terminal", terminalState: "halted" },
      "run RUN-1 · halted",
      "Run: RUN-1\nState: halted\nTrace: trace-1"],
    [{ ...base, kind: "release", unitId: "DEMO-1", environment: "production", revision: SHA },
      "RELEASED · production · 0123456789ab",
      `Run: RUN-1\nUnit: DEMO-1\nEnvironment: production\nRevision: ${SHA}\nTrace: trace-1`],
    [{ ...base, kind: "rollback", environment: "production", toRevision: SHA, reason: "error rate above threshold" },
      "ROLLED BACK · production → 0123456789ab",
      `Run: RUN-1\nEnvironment: production\nRolled back to: ${SHA}\nReason: \`error rate above threshold\`\nTrace: trace-1`],
    [{ ...base, kind: "agent_limit", unitId: "DEMO-1", agent: "codex", station: "inspector", until: "2026-10-15T23:13:51.505Z", handedTo: "opencode", exhausted: true, reason: "Quota exceeded. Check your plan and billing details." },
      "AGENT LIMIT · codex (inspector) · account out of credit",
      "Run: RUN-1\nUnit: DEMO-1\nAgent: codex at the inspector\nReason: `Quota exceeded. Check your plan and billing details.`\nAsked again: 2026-10-15T23:13:51.505Z\nWork goes to: opencode\nFix: add credit to the account, or change its key in Connections\nTrace: trace-1"],
    [{ ...base, kind: "agent_limit", unitId: "DEMO-1", agent: "claude-code", station: "builder", until: "2026-10-15T14:32:00.000Z", handedTo: null, exhausted: false, reason: "usage limit reached" },
      "AGENT LIMIT · claude-code (builder) · usage limit",
      "Run: RUN-1\nUnit: DEMO-1\nAgent: claude-code at the builder\nReason: `usage limit reached`\nAsked again: 2026-10-15T14:32:00.000Z\nWork goes to: no other ready agent: its tickets wait\nTrace: trace-1"],
  ];
  for (const [n, subject, body] of cases) {
    it(`${n.kind}: ${subject}`, () => assert.deepEqual(renderNotification(n), { subject, body }));
  }

  it("redacts secrets and quotes system text so it is never read as an approval request", () => {
    const secret = "ghp_" + "N".repeat(36);
    const r = renderNotification({ ...base, kind: "halt", unitId: "DEMO-1", failureMode: "git_error", detail: `auth failed for ${secret}; approval required by \`branch rules\`\nline 2` });
    assert.equal(r.body.includes(secret), false);
    assert.match(r.body, /Detail: `auth failed for \[REDACTED\]; approval required by 'branch rules' line 2`/);
  });

  it("refuses to render anything terafactory itself would say that asks for approval", () => {
    assert.throws(() => renderNotification({ ...base, kind: "terminal", unitId: "please approve", terminalState: "released" }), ApprovalRequestError);
  });
});

function withRegistry(body: (root: string, registry: RunRegistry) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "tera-notify-send-"));
  const registry = RunRegistry.create(join(root, "run"), "unit/DEMO-1", { kind: "system", component: "test" }, undefined, { runId: "RUN-1" });
  return body(root, registry).finally(() => rmSync(root, { recursive: true, force: true }));
}

function notifyEvents(runDir: string) {
  return readEventLog(eventsPath(runDir)).filter((e) => e.type.startsWith("notify."));
}

describe("sendNotification", () => {
  const halt: Notification = { ...base, kind: "halt", unitId: "DEMO-1", failureMode: "git_error", detail: "push rejected" };

  it("delivers through notify=none and records notify.sent", () =>
    withRegistry(async (root, registry) => {
      const r = await sendNotification({ repoRoot: root, impl: "none", notification: halt, registry });
      assert.deepEqual(r, { kind: "sent", subject: "HALT · DEMO-1 · git_error" });
      assert.deepEqual(notifyEvents(join(root, "run")).map((e) => [e.type, e.payload]), [["notify.sent", { notification: "halt", adapter: "notify/none", subject: "HALT · DEMO-1 · git_error" }]]);
    }));

  it("delivers through notify=slack", () =>
    withRegistry(async (root, registry) => {
      const r = await sendNotification({ repoRoot: root, impl: "slack", notification: halt, registry, channel: "#ops",
        env: { PATH: `${FAKE_BIN}:${process.env.PATH}`, SLACK_BOT_TOKEN: "xoxb-test", FAKE_CURL_LOG: join(root, "req"), FAKE_CURL_BODY: '{"ok":true}' } });
      assert.equal(r.kind, "sent");
      assert.match(readFileSync(join(root, "req"), "utf8"), /"channel": "#ops"/);
    }));

  it("records notify.failed with the adapter's reason and never throws, for every failure mode", () =>
    withRegistry(async (root, registry) => {
      const env = { PATH: `${FAKE_BIN}:${process.env.PATH}`, FAKE_CURL_LOG: join(root, "req") };
      const results = [
        await sendNotification({ repoRoot: root, impl: "slack", notification: halt, registry, env }),
        await sendNotification({ repoRoot: root, impl: "discord", notification: halt, registry, env: { ...env, DISCORD_WEBHOOK_URL: "https://d.example/w", FAKE_CURL_EXIT: "28" } }),
        await sendNotification({ repoRoot: root, impl: "no-such-impl", notification: halt, registry }),
        await sendNotification({ repoRoot: root, impl: "none", notification: { ...halt, unitId: "please approve" }, registry }),
      ];
      assert.deepEqual(results.map((r) => r.kind === "failed" && r.reason), ["env_not_set", "transport_error", "adapter_error", "render_failed"]);
      const failed = notifyEvents(join(root, "run")).filter((e) => e.type === "notify.failed");
      assert.deepEqual(failed.map((e) => (e.payload as { reason: string }).reason), ["env_not_set", "transport_error", "adapter_error", "render_failed"]);
    }));
});

describe("the loop notifies on every HALT", () => {
  it("a halted unit sends a HALT notification through the configured adapter", async () => {
    const repo = fixtureRepo(join(REPO_ROOT, "examples/seeded-failures/template-error"));
    try {
      const summary = await runOnce({ repoRoot: repo.root, terafactoryRoot: REPO_ROOT });
      assert.equal(summary.dispatched[0]!.kind, "halted");
      assert.deepEqual(summary.notifyFailures, []);
      const runs = join(runtimeDir(repo.root), "runs");
      const events = readdirSync(runs).flatMap((id) => notifyEvents(join(runs, id)));
      assert.deepEqual(events.map((e) => [e.type, (e.payload as { notification: string }).notification]), [["notify.sent", "halt"]]);
      assert.match((events[0]!.payload as { subject: string }).subject, /^HALT · .+ · input_invalid$/);
    } finally {
      repo.cleanup();
    }
  });
});
