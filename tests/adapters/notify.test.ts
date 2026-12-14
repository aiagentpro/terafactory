// W12-AUDIT-003, FR-AUDIT-03 — golden output and failure-mode
// tests for every shipped notify adapter. The real adapter scripts run;
// only `curl` is replaced on PATH (tests/adapters/fixtures/bin/curl).

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { callAdapter } from "../../cli/src/adapters/loader.ts";

const FAKE_BIN = resolve(import.meta.dirname, "fixtures", "bin");
const SUBJECT = "HALT · DEMO-1 · git_error";
const BODY = "Unit DEMO-1 halted.\nRecovery: repair_environment";

async function send(impl: string, env: Record<string, string>, channel = "") {
  const dir = mkdtempSync(join(tmpdir(), "tera-notify-"));
  const log = join(dir, "request");
  try {
    const r = await callAdapter({
      category: "notify",
      impl,
      fn: "tera_notify_send",
      args: [channel, SUBJECT, BODY],
      repoRoot: dir,
      env: { PATH: `${FAKE_BIN}:${process.env.PATH}`, HOME: process.env.HOME ?? "", FAKE_CURL_LOG: log, ...env },
    });
    const request = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
    const maxTime = existsSync(`${log}.max_time`) ? readFileSync(`${log}.max_time`, "utf8").trim() : undefined;
    return { r, url: request[0], payload: request[1] ? (JSON.parse(request[1]) as Record<string, unknown>) : undefined, maxTime };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SLACK = { SLACK_BOT_TOKEN: "xoxb-test-token-000", SLACK_CHANNEL: "#factory" };
const DISCORD = { DISCORD_WEBHOOK_URL: "https://discord.example/api/webhooks/1/abc" };

describe("notify=none (golden)", () => {
  it("records the intent and succeeds without sending anything", async () => {
    const { r, url } = await send("none", {}, "#ops");
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.parsed, { ok: true, operation: "noop", channel: "#ops", subject: SUBJECT });
    assert.equal(url, undefined);
  });
});

describe("notify=slack (golden and failure modes)", () => {
  it("posts subject and body to the configured default channel with a bounded timeout", async () => {
    const { r, url, payload, maxTime } = await send("slack", { ...SLACK, FAKE_CURL_BODY: '{"ok":true,"ts":"1.2"}' });
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.parsed, { ok: true, operation: "send", channel: "#factory" });
    assert.equal(url, "https://slack.com/api/chat.postMessage");
    assert.deepEqual(payload, { channel: "#factory", text: `*${SUBJECT}*\n${BODY}` });
    assert.equal(maxTime, "10");
  });

  it("uses an explicit channel over the default and honours TERA_NOTIFY_TIMEOUT_S", async () => {
    const { payload, maxTime } = await send("slack", { ...SLACK, FAKE_CURL_BODY: '{"ok":true}', TERA_NOTIFY_TIMEOUT_S: "3" }, "#release");
    assert.equal(payload?.channel, "#release");
    assert.equal(maxTime, "3");
  });

  it("fails typed when not configured, on an API error, and on a transport failure or timeout", async () => {
    const noToken = await send("slack", { SLACK_CHANNEL: "#factory" });
    assert.deepEqual(noToken.r.parsed, { ok: false, reason: "env_not_set", var: "SLACK_BOT_TOKEN", operation: "send" });
    assert.notEqual(noToken.r.exitCode, 0);
    const noChannel = await send("slack", { SLACK_BOT_TOKEN: SLACK.SLACK_BOT_TOKEN });
    assert.deepEqual(noChannel.r.parsed, { ok: false, reason: "env_not_set", var: "SLACK_CHANNEL", operation: "send" });
    const api = await send("slack", { ...SLACK, FAKE_CURL_BODY: '{"ok":false,"error":"channel_not_found"}' });
    assert.deepEqual(api.r.parsed, { ok: false, reason: "slack_api_error", error: "channel_not_found" });
    assert.notEqual(api.r.exitCode, 0);
    for (const code of ["7", "28"]) {
      const t = await send("slack", { ...SLACK, FAKE_CURL_EXIT: code });
      assert.deepEqual(t.r.parsed, { ok: false, reason: "transport_error" });
      assert.notEqual(t.r.exitCode, 0);
    }
  });

  it("never prints the bot token", async () => {
    const { r } = await send("slack", { ...SLACK, FAKE_CURL_BODY: '{"ok":true}' });
    assert.equal((r.stdout + r.stderr).includes(SLACK.SLACK_BOT_TOKEN), false);
  });
});

describe("notify=discord (golden and failure modes)", () => {
  it("posts subject and body to the webhook with a bounded timeout", async () => {
    const { r, url, payload, maxTime } = await send("discord", { ...DISCORD, FAKE_CURL_STATUS: "204" }, "#ignored");
    assert.equal(r.exitCode, 0);
    assert.deepEqual(r.parsed, { ok: true, operation: "send" });
    assert.equal(url, DISCORD.DISCORD_WEBHOOK_URL);
    assert.deepEqual(payload, { content: `**${SUBJECT}**\n${BODY}` });
    assert.equal(maxTime, "10");
  });

  it("fails typed when not configured, on an HTTP error, and on a transport failure", async () => {
    const missing = await send("discord", {});
    assert.deepEqual(missing.r.parsed, { ok: false, reason: "env_not_set", var: "DISCORD_WEBHOOK_URL", operation: "send" });
    const http = await send("discord", { ...DISCORD, FAKE_CURL_STATUS: "429", FAKE_CURL_BODY: "rate limited" });
    assert.deepEqual(http.r.parsed, { ok: false, reason: "discord_webhook_error", status: 429, detail: "rate limited" });
    assert.notEqual(http.r.exitCode, 0);
    const transport = await send("discord", { ...DISCORD, FAKE_CURL_EXIT: "28" });
    assert.deepEqual(transport.r.parsed, { ok: false, reason: "transport_error" });
  });

  it("never prints the webhook URL", async () => {
    const { r } = await send("discord", { ...DISCORD, FAKE_CURL_STATUS: "204" });
    assert.equal((r.stdout + r.stderr).includes("webhooks/1/abc"), false);
  });
});
