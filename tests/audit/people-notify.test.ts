// notifications to the right person, by company role. Each person
// chooses their own channel and events; an outcome reaches only those it
// concerns (by role, and for a ticket by being its requester or assignee, or
// a Product Owner); delivery is a Slack direct message or an email through
// the notify adapters; messages link to the floor, are redacted and never ask
// for approval; a failure is returned to be recorded, never thrown.

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { defaultEvents, notifyPeople, NotifyPreferenceError, readPrefs, recipientsOf, savePreference, weeklySummary, type NotifyPreference, type PersonalNotice } from "../../cli/src/audit/people-notify.ts";
import { personalNotices } from "../../cli/src/loop/orchestrator.ts";
import { registerSecretValues } from "../../cli/src/harness/redaction.ts";
import type { LoadedConfig } from "../../cli/src/config/config-loader.ts";
import type { Issue } from "../../cli/src/loop/workflow.ts";

const EMAIL_ADAPTER = resolve(import.meta.dirname, "../../factory/adapters/notify/email.sh");
const pref = (roles: string[], over: Partial<NotifyPreference> = {}): NotifyPreference => ({ via: "slack", address: "U0TEST", events: defaultEvents(roles), roles, aliases: [], ...over });

/** A package root whose notify adapters record each message they are asked to send; `fail` refuses one channel. */
function fakeNotify(fail?: string): { root: string; sent: () => string[][] } {
  const root = mkdtempSync(join(tmpdir(), "tera-notify-pkg-"));
  mkdirSync(join(root, "factory", "adapters", "notify"), { recursive: true });
  const log = join(root, "sent.jsonl");
  for (const impl of ["slack", "email"]) {
    const f = join(root, "factory", "adapters", "notify", `${impl}.sh`);
    writeFileSync(f, `#!/usr/bin/env bash\nprintf '%s\\n' "$(node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "${impl}" "$2" "$3" "$4")" >> "${log}"\nif [ "$2" = "${fail ?? "-"}" ]; then echo '{"ok":false,"reason":"slack_api_error"}'; exit 1; fi\necho '{"ok":true,"operation":"send"}'\n`);
    chmodSync(f, 0o755);
  }
  return { root, sent: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []) };
}

describe("notifications to the right person (KT-319)", () => {
  it("tells each role what concerns it, and about a ticket only those it concerns", () => {
    const prefs = {
      priya: pref(["stakeholder"], { aliases: ["priya@acme.test"] }),
      sam: pref(["stakeholder"]),
      po: pref(["product_owner"]),
      rev: pref(["reviewer"]),
      qa: pref(["qa"]),
      lead: pref(["engineering_lead"]),
      exec: pref(["executive"]),
      admin: pref(["admin"]),
      quiet: pref(["engineering_lead"], { via: "none" }),
      optedOut: pref(["reviewer"], { events: [] }),
    };
    const ticket = (event: PersonalNotice["event"]) => recipientsOf({ event, unitId: "K-1", requester: "Priya@Acme.test", assignees: [], subject: "s", lines: [] }, prefs);
    assert.deepEqual(ticket("ticket_done"), ["po", "priya"], "whoever asked for it, by alias and without case, and the Product Owner");
    assert.deepEqual(ticket("review_waiting"), ["rev"]);
    assert.deepEqual(ticket("ready_to_verify"), ["qa"]);
    assert.deepEqual(ticket("line_stopped"), ["lead"], "a lead who chose nothing is told nothing");
    assert.deepEqual(recipientsOf({ event: "weekly_summary", subject: "s", lines: [] }, prefs), ["exec"]);
    assert.deepEqual(recipientsOf({ event: "connection_failed", subject: "s", lines: [] }, prefs), ["admin"]);
  });

  it("lets a person choose only their own channel and the events their roles are told about", () => {
    const root = mkdtempSync(join(tmpdir(), "tera-prefs-"));
    try {
      const who = { id: "rev", roles: ["reviewer"] as const };
      assert.throws(() => savePreference(root, who, { via: "slack", address: "not-an-id" }, {}), NotifyPreferenceError);
      assert.throws(() => savePreference(root, who, { via: "email", address: "nope" }, {}), /not an email address/);
      assert.throws(() => savePreference(root, who, { via: "email", address: "r@acme.test", events: ["weekly_summary"] }, {}), /not something your roles are told about/);
      savePreference(root, who, { via: "email", address: "r@acme.test" }, {});
      assert.deepEqual(readPrefs(root, {})["rev"], { via: "email", address: "r@acme.test", events: ["review_waiting"], roles: ["reviewer"], aliases: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("delivers by each person's channel, linking the floor, redacted, and returns a failure rather than throwing", async () => {
    const pkg = fakeNotify("U0FAIL");
    try {
      writeFileSync(join(pkg.root, "notify-prefs.json"), JSON.stringify({ schema_version: 1, people: { a: pref(["engineering_lead"], { address: "U0LEAD" }), b: pref(["delivery_lead"], { via: "email", address: "b@acme.test" }), c: pref(["engineering_lead"], { address: "U0FAIL" }) } }));
      registerSecretValues(["sk-TEST-only-leak-77"]);
      const env = { PATH: process.env["PATH"], TERA_SERVER_DATA: pkg.root };
      const results = await notifyPeople(pkg.root, { event: "line_stopped", unitId: "K-1", subject: "K-1 stopped: stalled", lines: ["detail sk-TEST-only-leak-77"], link: "https://floor.acme.test/units/K-1" }, { env, terafactoryRoot: pkg.root });
      assert.deepEqual(results, [{ to: "a", ok: true }, { to: "b", ok: true }, { to: "c", ok: false, reason: "slack_api_error" }]);
      const sent = pkg.sent();
      assert.deepEqual(sent.map((m) => [m[0], m[1]]), [["slack", "U0LEAD"], ["email", "b@acme.test"], ["slack", "U0FAIL"]]);
      assert.match(sent[0]![3]!, /Open: https:\/\/floor\.acme\.test\/units\/K-1/);
      assert.doesNotMatch(JSON.stringify(sent), /sk-TEST-only-leak-77/);
      const refused = await notifyPeople(pkg.root, { event: "line_stopped", subject: "Please approve K-1", lines: [] }, { env, terafactoryRoot: pkg.root });
      assert.ok(refused.every((r) => !r.ok && /render_failed/.test(r.reason ?? "")), "a message that would ask for approval is never sent");
    } finally {
      rmSync(pkg.root, { recursive: true, force: true });
    }
  });

  it("turns a unit's outcome into what each person is told", () => {
    const issue = { identifier: "K-1", title: "Export invoices", relationship: { requester: "priya", assignees: ["eng"] } } as unknown as Issue;
    const config = { floor: { public_url: "https://floor.acme.test/" }, factory: { auto_merge: false } } as unknown as LoadedConfig;
    const certified = personalNotices({ identifier: "K-1", runId: "r", kind: "verifying", attempts: 1, certification: { kind: "decided", verdict: "CERTIFIED" } }, issue, config);
    assert.deepEqual(certified.map((n) => n.event), ["ticket_done", "review_waiting", "ready_to_verify"]);
    assert.equal(certified[0]!.link, "https://floor.acme.test/units/K-1");
    const halted = personalNotices({ identifier: "K-1", runId: "r", kind: "halted", reason: "ticket_not_buildable", detail: "no criteria" }, issue, config);
    assert.deepEqual(halted.map((n) => n.event), ["line_stopped", "ticket_needs_you"]);
    assert.deepEqual(personalNotices({ identifier: "K-1", runId: "r", kind: "halted", reason: "agent_limit", detail: "limit" }, issue, config).map((n) => n.event), ["line_stopped", "connection_failed"]);
    assert.deepEqual(personalNotices({ identifier: "K-1", runId: "r", kind: "verifying", attempts: 1, certification: { kind: "decided", verdict: "NOT_CERTIFIED" } }, issue, config), []);
  });

  it("sends the weekly summary at most once a week, and counts nothing when nobody chose it", async () => {
    const pkg = fakeNotify();
    try {
      const env = { PATH: process.env["PATH"], TERA_SERVER_DATA: pkg.root };
      let counted = 0;
      const count = () => { counted++; return { certified: 4, costPerCertified: 2.5, stopped: 1, escapes: 0 }; };
      assert.deepEqual(await weeklySummary(pkg.root, "app", count, new Date("2026-10-06T09:00:00Z"), { env, terafactoryRoot: pkg.root }), []);
      assert.equal(counted, 0);
      writeFileSync(join(pkg.root, "notify-prefs.json"), JSON.stringify({ schema_version: 1, people: { cto: pref(["executive"], { address: "U0CTO" }) } }));
      assert.equal((await weeklySummary(pkg.root, "app", count, new Date("2026-10-06T09:00:00Z"), { env, terafactoryRoot: pkg.root })).length, 1);
      assert.equal((await weeklySummary(pkg.root, "app", count, new Date("2026-10-10T09:00:00Z"), { env, terafactoryRoot: pkg.root })).length, 0, "not again within the week");
      assert.equal((await weeklySummary(pkg.root, "app", count, new Date("2026-10-13T09:00:01Z"), { env, terafactoryRoot: pkg.root })).length, 1);
      assert.match(pkg.sent()[0]![3]!, /4 certified this week, \$2\.50 per certified change\./);
    } finally {
      rmSync(pkg.root, { recursive: true, force: true });
    }
  });
});

describe("notify=email (golden)", () => {
  /** A curl that records its arguments and the message it would upload. */
  function fakeCurl(exit = 0): { bin: string; log: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "tera-fake-curl-"));
    const log = join(dir, "args");
    writeFileSync(join(dir, "curl"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${log}"\nwhile [ $# -gt 0 ]; do if [ "$1" = "--upload-file" ]; then cp "$2" "${log}.message"; fi; shift; done\nif [ ${exit} -ne 0 ]; then echo "curl: (67) Login denied" >&2; exit ${exit}; fi\n`);
    chmodSync(join(dir, "curl"), 0o755);
    return { bin: dir, log, dir };
  }
  const run = (env: Record<string, string>, to: string) => {
    const r = spawnSync("bash", [EMAIL_ADAPTER, "tera_notify_send", to, "K-1 is certified", "Open: https://floor.acme.test/units/K-1"], { env: { PATH: `${env["BIN"]}:${process.env["PATH"]}`, ...env }, encoding: "utf8" });
    return { status: r.status, json: JSON.parse(r.stdout.trim().split("\n").pop() ?? "{}") as Record<string, unknown>, stderr: r.stderr };
  };

  it("sends one plain-text message over TLS to one address", () => {
    const c = fakeCurl();
    try {
      const r = run({ BIN: c.bin, SMTP_URL: "smtps://smtp.acme.test:465", SMTP_FROM: "tera@acme.test", SMTP_USER: "tera", SMTP_PASSWORD: "pw-TEST-only" }, "b@acme.test");
      assert.deepEqual(r.json, { ok: true, operation: "send", channel: "email" });
      const args = readFileSync(c.log, "utf8").split("\n");
      for (const a of ["--ssl-reqd", "--mail-rcpt", "b@acme.test", "--mail-from", "tera@acme.test", "smtps://smtp.acme.test:465"]) assert.ok(args.includes(a), a);
      assert.match(readFileSync(`${c.log}.message`, "utf8"), /^From: tera@acme\.test\r\nTo: b@acme\.test\r\nSubject: K-1 is certified\r\n/);
      assert.doesNotMatch(r.stderr, /pw-TEST-only/);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });

  it("refuses a missing setting, an address that could inject headers, and reports a refused login", () => {
    const c = fakeCurl(67);
    try {
      assert.deepEqual([run({ BIN: c.bin, SMTP_FROM: "t@a.test" }, "b@acme.test").json["reason"], run({ BIN: c.bin, SMTP_FROM: "t@a.test" }, "b@acme.test").json["var"]], ["env_not_set", "SMTP_URL"]);
      assert.equal(run({ BIN: c.bin, SMTP_URL: "smtps://x", SMTP_FROM: "t@a.test" }, "b@acme.test\r\nBcc: all@acme.test").json["reason"], "bad_recipient");
      const refused = run({ BIN: c.bin, SMTP_URL: "smtps://x", SMTP_FROM: "t@a.test" }, "b@acme.test");
      assert.equal(refused.json["reason"], "transport_error");
      assert.equal(refused.status, 1);
    } finally {
      rmSync(c.dir, { recursive: true, force: true });
    }
  });
});
