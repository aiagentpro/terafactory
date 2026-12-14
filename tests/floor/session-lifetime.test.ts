// (ADR-089, FR-PERSONA-04): a session lasts days and renews by use,
// ends at its cap or when the provider or membership refuses the person,
// is listed and revocable by its owner, and guarded actions need a recent
// sign-in. Time is a frozen clock the tests move.

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { localPath, sessionPolicy, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, SESSION_RENEW_AUDIT_MS, STEP_UP_MS, parseIdentityConfig, FloorAuthError, type IdentityConfig, type MemberRow, type SessionAuditEvent } from "../../cli/src/floor/auth.ts";
import { recordSessionEvent } from "../../cli/src/floor/session-audit.ts";
import { runEventsPath } from "../../cli/src/audit/event-chain.ts";
import { runtimeDir } from "../../cli/src/runtime/runtime-state.ts";
import { startFloor, raw, type TestFloor } from "./helpers.ts";
import { startFakeOidc, type FakeOidc } from "./fake-oidc.ts";

const HOUR = 3_600_000;
const START = Date.parse("2026-10-10T09:00:00Z");
const SECRET_ENV = "TERA_TEST_SESSION_SECRET";

describe("session policy", () => {
  it("defaults to a week idle, a month at most and a day for step-up", () => {
    const p = sessionPolicy({});
    assert.equal(p.idleMs, SESSION_IDLE_MS);
    assert.equal(p.absoluteMs, SESSION_ABSOLUTE_MS);
    assert.equal(p.stepUpMs, STEP_UP_MS);
    assert.equal(SESSION_IDLE_MS, 7 * 24 * HOUR);
    assert.equal(SESSION_ABSOLUTE_MS, 30 * 24 * HOUR);
  });

  it("reads the identity block, and never lets idle outlast the cap", () => {
    assert.deepEqual(sessionPolicy({ session_hours: 48, idle_hours: 6, step_up_minutes: 5 }), { absoluteMs: 48 * HOUR, idleMs: 6 * HOUR, stepUpMs: 5 * 60_000 });
    assert.equal(sessionPolicy({ session_hours: 10, idle_hours: 100 }).idleMs, 10 * HOUR);
    assert.equal(sessionPolicy({ session_hours: 2 }).idleMs, 2 * HOUR);
  });

  it("refuses values outside the contract", () => {
    for (const bad of [{ session_hours: 2161 }, { session_hours: 0 }, { idle_hours: 0 }, { idle_hours: 2161 }, { step_up_minutes: 0 }, { step_up_minutes: 1441 }]) {
      assert.throws(() => parseIdentityConfig({ provider: "local", ...bad }), (e: unknown) => e instanceof FloorAuthError && e.failure_mode === "floor.identity_invalid");
    }
    parseIdentityConfig({ provider: "local", session_hours: 2160, idle_hours: 2160, step_up_minutes: 1440 });
  });

  it("follows a step-up only to a path on this floor", () => {
    assert.equal(localPath("/settings"), "/settings");
    assert.equal(localPath("//evil.example"), "/");
    assert.equal(localPath("/\\evil.example"), "/");
    assert.equal(localPath("https://evil.example"), "/");
    assert.equal(localPath(null), "/");
  });
});

describe("a local floor's session", () => {
  let root: string;
  let floor: TestFloor;
  let clock = START;
  let members: readonly MemberRow[] = [{ id: "priya", roles: ["admin", "engineering_lead"] }, { id: "sam", roles: ["executive"] }];
  const audit: SessionAuditEvent[] = [];

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-session-"));
    floor = await startFloor(root, { provider: "local" }, {
      authNow: () => clock,
      membership: () => ({ source: "static", static: members }),
      audit: (e) => audit.push(e),
    });
  });
  after(async () => {
    await floor.close();
    rmSync(root, { recursive: true, force: true });
  });

  const status = async (): Promise<number> => (await floor.call("/api/me")).status;

  it("is still there the morning after: idle for sixteen hours is not a sign-in", async () => {
    await floor.signIn("priya");
    clock += 16 * HOUR;
    assert.equal(await status(), 200);
  });

  it("renews with use, so a person in daily use is never signed out inside the cap", async () => {
    await floor.signIn("priya");
    const signedInAt = clock;
    for (let visit = 0; visit < 4; visit += 1) {
      clock += 6 * 24 * HOUR - 1; // just under the idle window, each time
      assert.equal(await status(), 200, `visit ${visit}`);
    }
    assert.ok(clock - signedInAt > SESSION_IDLE_MS * 3, "far longer than the idle window in all");
  });

  it("ends at the idle window", async () => {
    await floor.signIn("priya");
    clock += SESSION_IDLE_MS;
    assert.equal(await status(), 401);
  });

  it("ends at the absolute cap however it is used", async () => {
    await floor.signIn("priya");
    const signedInAt = clock;
    while (clock - signedInAt < SESSION_ABSOLUTE_MS - 5 * 24 * HOUR) {
      clock += 5 * 24 * HOUR;
      assert.equal(await status(), 200);
    }
    clock = signedInAt + SESSION_ABSOLUTE_MS;
    assert.equal(await status(), 401);
  });

  it("ends on the next request of a person removed from membership", async () => {
    await floor.signIn("sam");
    assert.equal(await status(), 200);
    members = members.filter((m) => m.id !== "sam");
    assert.equal(await status(), 401);
    members = [...members, { id: "sam", roles: ["executive"] }];
    assert.equal(await status(), 401, "coming back needs a new sign-in");
  });

  it("is exempt from step-up, since a trial sign-in proves nothing a second would", async () => {
    await floor.signIn("priya");
    clock += 3 * STEP_UP_MS;
    const r = await floor.call("/api/actions/settings", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.notEqual(JSON.parse(r.body).failure_mode, "floor.step_up_required");
  });

  it("records start, renewal, expiry and sign-out without ever naming the token", async () => {
    audit.length = 0;
    await floor.signIn("priya");
    const token = floor.cookie.split("=")[1]!;
    await status();
    clock += SESSION_RENEW_AUDIT_MS;
    await status();
    await status(); // the same minute: not another record
    await floor.call("/auth/logout", { method: "POST" });
    assert.deepEqual(audit.map((e) => e.action), ["session_start", "session_renew", "session_revoke"]);
    assert.ok(audit.every((e) => e.userId === "priya" && /^[0-9a-f]{16}$/.test(e.session)));
    assert.ok(!JSON.stringify(audit).includes(token));

    audit.length = 0;
    await floor.signIn("priya");
    clock += SESSION_IDLE_MS;
    await status();
    assert.deepEqual(audit.map((e) => e.action), ["session_start", "session_expire"]);
    assert.match(audit[1]!.detail, /idle/);
  });

  it("lists a person's own sessions and ends one of them from another", async () => {
    // Earlier tests left sessions behind: the list is each person's own, so start from one.
    await floor.signIn("priya");
    const tidy = JSON.parse((await floor.call("/api/sessions")).body).sessions as { ref: string; current: boolean }[];
    for (const s of tidy.filter((x) => !x.current)) await floor.call("/api/sessions/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: s.ref }) });
    const first = floor.cookie;
    await floor.signIn("priya");
    const second = floor.cookie;
    await floor.signIn("sam");
    const sams = floor.cookie;

    floor.cookie = second;
    const listed = JSON.parse((await floor.call("/api/sessions")).body) as { sessions: { ref: string; current: boolean; via: string }[]; step_up_minutes: number };
    assert.equal(listed.step_up_minutes, 1440);
    assert.equal(listed.sessions.length, 2, "priya's two, never sam's");
    assert.equal(listed.sessions.filter((s) => s.current).length, 1);
    assert.ok(listed.sessions.every((s) => s.via === "local"));
    assert.ok(!JSON.stringify(listed).includes(second.split("=")[1]!), "never the token");

    const other = listed.sessions.find((s) => !s.current)!;
    assert.equal((await floor.call("/api/sessions/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: other.ref }) })).status, 200);
    floor.cookie = first;
    assert.equal(await status(), 401, "the one that was ended");
    floor.cookie = second;
    assert.equal(await status(), 200, "the one that ended it");

    // Another person's session is not theirs to end, and says so as an unknown one.
    floor.cookie = sams;
    const mine = JSON.parse((await floor.call("/api/sessions")).body).sessions[0].ref as string;
    floor.cookie = second;
    const r = await floor.call("/api/sessions/revoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: mine }) });
    assert.equal(r.status, 404);
    floor.cookie = sams;
    assert.equal(await status(), 200);
  });

  it("answers a session list with nothing for no session", async () => {
    assert.equal((await floor.call("/api/sessions", { signedIn: false })).status, 401);
    assert.equal((await floor.call("/api/sessions/revoke", { method: "POST", signedIn: false, headers: { "content-type": "application/json" }, body: "{\"ref\":\"0123456789abcdef\"}" })).status, 401);
  });

  it("records each change on the project's access run, chained like the rest", async () => {
    const sink: SessionAuditEvent = { action: "session_start", userId: "priya", roles: ["admin"], session: "0123456789abcdef", detail: "signed in with local" };
    recordSessionEvent(root, sink);
    recordSessionEvent(root, { ...sink, action: "session_revoke", detail: "signed out" });
    const run = readFileSync(join(runtimeDir(root), "access", "access-run-id"), "utf8").trim();
    const lines = readFileSync(runEventsPath(root, run), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; actor: { id: string }; payload: { action?: string; target?: string } });
    const ops = lines.filter((l) => l.type === "operator_action");
    assert.deepEqual(ops.map((o) => o.payload.action), ["session_start", "session_revoke"]);
    assert.ok(ops.every((o) => o.actor.id === "priya" && o.payload.target === "0123456789abcdef"));
  });
});

describe("step-up on a floor behind OIDC", () => {
  let root: string;
  let idp: FakeOidc;
  let floor: TestFloor;
  let clock = START;
  const audit: SessionAuditEvent[] = [];

  /** Follows /auth/login (or the step-up variant) through the provider and back; the cookie it sets, if any. */
  async function signInAt(path: string, cookie = ""): Promise<{ status: number; location: string; cookie: string }> {
    const start = await raw(floor.port, path, { headers: cookie ? { cookie } : {} });
    assert.equal(start.status, 302, start.body);
    const authorize = new URL(String(start.headers.location));
    const bounce = await fetch(authorize, { redirect: "manual" });
    const callback = new URL(String(bounce.headers.get("location")));
    const back = await raw(floor.port, callback.pathname + callback.search, { headers: cookie ? { cookie } : {} });
    return { status: back.status, location: String(back.headers.location ?? ""), cookie: String(back.headers["set-cookie"] ?? "").split(";")[0] ?? "" };
  }

  const guarded = async (): Promise<{ status: number; mode: string }> => {
    const r = await floor.call("/api/actions/settings", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    return { status: r.status, mode: JSON.parse(r.body).failure_mode };
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "tera-stepup-"));
    idp = await startFakeOidc("floor-client", "s3cret");
    idp.claims = { email: "priya@example.com", email_verified: true, name: "Priya" };
    floor = await startFloor(root, {
      provider: "oidc",
      oidc: { issuer: idp.issuer, client_id: "floor-client", client_secret_env: SECRET_ENV },
      membership: { source: "static", static: [{ id: "priya@example.com", roles: ["admin", "engineering_lead"] }, { id: "sam@example.com", roles: ["admin", "engineering_lead"] }] },
    }, { env: { [SECRET_ENV]: "s3cret" }, authNow: () => clock, audit: (e) => audit.push(e) });
  });
  after(async () => {
    await floor.close();
    await idp.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("lets a fresh sign-in take a guarded action, and refuses it once the window has passed", async () => {
    floor.cookie = (await signInAt("/auth/login")).cookie;
    assert.notEqual((await guarded()).mode, "floor.step_up_required", "just signed in");
    clock += STEP_UP_MS - 1;
    assert.notEqual((await guarded()).mode, "floor.step_up_required", "inside the window");
    clock += 1;
    assert.deepEqual(await guarded(), { status: 403, mode: "floor.step_up_required" });
    const r = JSON.parse((await floor.call("/api/actions/settings", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).body);
    assert.match(r.detail, /step_up=1/);
    assert.equal((await floor.call("/api/me")).status, 200, "reading is never refused for it");
  });

  it("refuses every guarded route the same way", async () => {
    for (const path of ["settings", "require-certify", "secret", "people", "line", "sign-control", "grant-exception", "connect", "signing"]) {
      const r = await floor.call(`/api/actions/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(JSON.parse(r.body).failure_mode, "floor.step_up_required", path);
    }
    // An ordinary action is not guarded: it is refused for what it is, not for the sign-in's age.
    const stop = await floor.call("/api/actions/stop", { method: "POST", headers: { "content-type": "application/json" }, body: "{\"unit_id\":\"nope\"}" });
    assert.notEqual(JSON.parse(stop.body).failure_mode, "floor.step_up_required");
  });

  it("allows it again after signing in again, in the same session, and returns where the person was", async () => {
    audit.length = 0;
    const before = floor.cookie;
    const again = await signInAt("/auth/login?step_up=1&next=%2Fsettings", before);
    assert.equal(again.status, 303);
    assert.equal(again.location, "/settings");
    assert.equal(again.cookie, "", "no new session: the same one goes on");
    assert.notEqual((await guarded()).mode, "floor.step_up_required");
    assert.deepEqual(audit.map((e) => e.action), ["session_step_up"]);
  });

  it("lets the provider complete a step-up silently: it forces neither a prompt nor a fresh login", async () => {
    const start = await raw(floor.port, "/auth/login?step_up=1", { headers: { cookie: floor.cookie } });
    const authorize = new URL(String(start.headers.location));
    assert.equal(authorize.searchParams.get("prompt"), null);
    assert.equal(authorize.searchParams.get("max_age"), null);
  });

  it("never follows a step-up's next to another site", async () => {
    const again = await signInAt("/auth/login?step_up=1&next=https%3A%2F%2Fevil.example", floor.cookie);
    assert.equal(again.location, "/");
  });

  it("refuses a step-up by someone else, and leaves the session as stale as it was", async () => {
    clock += STEP_UP_MS;
    idp.claims = { email: "sam@example.com", email_verified: true, name: "Sam" };
    const start = await raw(floor.port, "/auth/login?step_up=1", { headers: { cookie: floor.cookie } });
    const bounce = await fetch(new URL(String(start.headers.location)), { redirect: "manual" });
    const callback = new URL(String(bounce.headers.get("location")));
    const back = await raw(floor.port, callback.pathname + callback.search, { headers: { cookie: floor.cookie } });
    assert.equal(back.status, 401);
    assert.equal((await guarded()).mode, "floor.step_up_required");
    idp.claims = { email: "priya@example.com", email_verified: true, name: "Priya" };
  });

  it("without a session, ?step_up=1 is an ordinary sign-in that starts one", async () => {
    const r = await signInAt("/auth/login?step_up=1&next=%2Fsettings");
    assert.equal(r.status, 303);
    assert.match(r.cookie, /^tera_floor_session=/);
    assert.equal(r.location, "/");
  });

  it("ends a session the provider has stopped vouching for, and says so in the audit", async () => {
    audit.length = 0;
    floor.cookie = (await signInAt("/auth/login")).cookie;
    idp.revoked = true;
    clock += 2 * 60_000;
    assert.equal((await floor.call("/api/me")).status, 401);
    idp.revoked = false;
    assert.ok(audit.some((e) => e.action === "session_expire" && /identity provider/.test(e.detail)), JSON.stringify(audit));
  });
});

describe("a step-up in the identity contract", () => {
  it("is part of IdentityConfig", () => {
    const cfg: IdentityConfig = { provider: "local", step_up_minutes: 10, idle_hours: 12, session_hours: 24 };
    assert.equal(parseIdentityConfig(cfg).step_up_minutes, 10);
  });
});
